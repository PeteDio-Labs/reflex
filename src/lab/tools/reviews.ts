/**
 * lab_reviews (PET-1218): every code review the lab recorded, read back from the review ledger.
 *
 * The ledger is the Hippocampus journal: one entry per review, tagged `review`, whose text is one JSON
 * object (CHG-0024, PET-1216). This tool only reads it. It filters by repo, PR, change and reviewer after
 * the read and never writes.
 *
 * ⚠ THE RECORD FORMAT LIVES IN ONE PLACE: `parseReview` below. The ledger writer is a separate thread's
 * work (PET-1216). If a field is renamed there, change this one function.
 *
 * ⚠ AN EMPTY RESULT IS A COUNT. `source` says how many journal entries were read, how many carried the
 * `review` tag, and how many of those did not parse. A journal read that hit its limit says so, because
 * older reviews may sit beyond it.
 *
 * ⚠ THE LEDGER HOLDS VERDICTS, COUNTS AND LINKS ONLY. No review text is returned, so nothing here can carry
 * a Codex finding into a model prompt.
 */
import { z } from 'zod';
import { readEntries, type Entry, type HippocampusConfig } from './hippocampus.js';
import { LabToolError, type LabTool } from './types.js';

export const REVIEW_TAG = 'review';
export const READ_LIMIT = 500;

export const REVIEW_STATES = ['requested', 'queued', 'done', 'failed', 'rate_limited'] as const;

const Record_ = z.object({
  repo: z.string().min(1),
  pr: z.number().int().min(1),
  head_sha: z.string().min(7),
  reviewer: z.string().min(1),
  state: z.enum(REVIEW_STATES),
  type: z.string().optional(),
  verdict: z.string().optional(),
  p0: z.number().int().min(0).optional(),
  p1: z.number().int().min(0).optional(),
  p2: z.number().int().min(0).optional(),
  p3: z.number().int().min(0).optional(),
  url: z.string().optional(),
  change: z.string().regex(/^CHG-\d{4,}$/).optional(),
  merged_sha: z.string().optional(),
});

export interface Review {
  at: string;
  repo: string;
  pr: number;
  headSha: string;
  reviewer: string;
  state: (typeof REVIEW_STATES)[number];
  type: string | null;
  verdict: string | null;
  findings: { p0: number; p1: number; p2: number; p3: number };
  url: string | null;
  change: string | null;
  mergedSha: string | null;
}

/** One journal entry to one review, or null when it is not a review record. */
export function parseReview(e: Pick<Entry, 'at' | 'text' | 'tags'>): Review | null {
  if (!e.tags?.includes(REVIEW_TAG)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(e.text);
  } catch {
    return null;
  }
  const r = Record_.safeParse(raw);
  if (!r.success) return null;
  const v = r.data;
  return {
    at: e.at,
    repo: v.repo,
    pr: v.pr,
    headSha: v.head_sha,
    reviewer: v.reviewer,
    state: v.state,
    type: v.type ?? null,
    verdict: v.verdict ?? null,
    findings: { p0: v.p0 ?? 0, p1: v.p1 ?? 0, p2: v.p2 ?? 0, p3: v.p3 ?? 0 },
    url: v.url ?? null,
    change: v.change ?? null,
    mergedSha: v.merged_sha ?? null,
  };
}

export interface ReadReviews {
  reviews: Review[];
  /** Journal entries read. */
  read: number;
  /** Entries tagged `review`. */
  tagged: number;
  /** Tagged entries that did not parse. */
  unparsed: number;
  /** True when the read returned its limit, so older entries may exist. */
  truncated: boolean;
}

export async function readReviews(cfg: HippocampusConfig, since?: string): Promise<ReadReviews> {
  const { entries } = await readEntries(cfg, READ_LIMIT, since);
  const tagged = entries.filter((e) => e.tags?.includes(REVIEW_TAG));
  const reviews = tagged.map(parseReview).filter((r): r is Review => r !== null);
  return { reviews, read: entries.length, tagged: tagged.length, unparsed: tagged.length - reviews.length, truncated: entries.length >= READ_LIMIT };
}

/** The reviews of one PR at its newest head: the review a merge decision should read. */
export function latestPerReviewer(reviews: Review[]): Review[] {
  const best = new Map<string, Review>();
  for (const r of reviews) {
    const k = `${r.repo}#${r.pr}|${r.reviewer}`;
    const cur = best.get(k);
    if (!cur || r.at > cur.at) best.set(k, r);
  }
  return [...best.values()];
}

export function reviewsTool(cfg: HippocampusConfig): LabTool {
  const input = z.strictObject({
    repo: z.string().regex(/^[\w.-]{1,60}$/).optional().describe('Only reviews of this repo, such as reflex'),
    pr: z.number().int().min(1).optional().describe('Only reviews of this PR number (use with repo)'),
    change: z.string().regex(/^CHG-\d{4,}$/).optional().describe('Only reviews of PRs in this change, such as CHG-0024'),
    reviewer: z.string().regex(/^[\w .-]{1,40}$/).optional().describe('Only this reviewer, such as codex or claude'),
    state: z.enum(REVIEW_STATES).optional(),
    since_days: z.number().int().min(1).max(60).optional().describe('How far back, default 14, at most 60'),
    limit: z.number().int().min(1).max(50).optional().describe('Most reviews, default 20, at most 50'),
  });
  return {
    name: 'lab_reviews',
    description:
      'List the code reviews the lab recorded, newest first, from the review ledger in the Hippocampus journal: repo, PR, the head sha reviewed, reviewer, review type, state ' +
      '(requested, queued, done, failed, rate_limited), verdict, finding counts p0 to p3 and a link. Filter by repo, pr, change, reviewer or state. ' +
      'It holds verdicts and counts, never the review text. A review of an older head does not cover a newer push: compare head_sha with the PR head.',
    input,
    async run(i: z.infer<typeof input>) {
      const days = i.since_days ?? 14;
      const limit = i.limit ?? 20;
      const since = new Date((cfg.now ?? Date.now)() - days * 86_400_000).toISOString();
      const r = await readReviews(cfg, since);
      const rows = r.reviews
        .filter((x) => (!i.repo || x.repo === i.repo) && (!i.pr || x.pr === i.pr) && (!i.change || x.change === i.change) && (!i.reviewer || x.reviewer === i.reviewer) && (!i.state || x.state === i.state))
        .sort((a, b) => (a.at < b.at ? 1 : -1));
      if (r.truncated) {
        // Older entries may sit beyond the read; a zero or a short list is then not complete.
        if (rows.length === 0) throw new LabToolError(`the journal read hit its ${READ_LIMIT} entry limit and none matched; narrow since_days to read fewer entries`);
      }
      return {
        source: `Hippocampus journal: read ${r.read} entries over ${days} d, ${r.tagged} tagged ${REVIEW_TAG}, ${r.unparsed} did not parse, ${rows.length} matched, ${Math.min(rows.length, limit)} shown${r.truncated ? `; READ HIT ITS ${READ_LIMIT} ENTRY LIMIT, older reviews may be missing` : ''}`,
        data: { reviews: rows.slice(0, limit) },
      };
    },
  };
}

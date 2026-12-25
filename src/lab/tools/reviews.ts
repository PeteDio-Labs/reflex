/**
 * lab_reviews (PET-1218): every code review the lab recorded, read back from the review ledger.
 *
 * The ledger is the Hippocampus journal: one entry per review event, tagged `review`, whose first line is
 * `REVIEW v=1 key=value ...` (CHG-0024, PET-1221). This tool only reads it. It filters by repo, PR, reviewer
 * and state after the read and never writes.
 *
 * ⚠ THE RECORD FORMAT LIVES IN ONE PLACE: `parseRecord` in `src/desk/review-ledger.ts`, which the desk writes
 * with. Do not parse the line again here.
 *
 * ⚠ AN EMPTY RESULT IS A COUNT. `source` says how many journal entries were read, how many carried the
 * `review` tag, and how many of those did not parse. A journal read that hit its limit says so, because
 * older reviews may sit beyond it.
 *
 * ⚠ THE LEDGER HOLDS VERDICTS, COUNTS AND LINKS ONLY. No review text is returned, so nothing here can carry
 * a Codex finding into a model prompt.
 */
import { z } from 'zod';
import { scoreReviews } from '../../review-replay/score.js';
import { parseRecord, type ReviewRecord } from '../../desk/review-ledger.js';
import { readEntries, type Entry, type HippocampusConfig } from './hippocampus.js';
import { LabToolError, type LabTool } from './types.js';

export const REVIEW_TAG = 'review';
export const READ_LIMIT = 500;

export const REVIEW_STATES = ['requested', 'queued', 'done', 'failed', 'rate_limited'] as const;

export interface Review {
  /** The journal entry's time. */
  at: string;
  repo: string;
  pr: number;
  /** The head the review read. */
  headSha: string;
  /** codex, claude, claude-standin, qwen, qwen-code or ci. */
  reviewer: string;
  type: string;
  state: ReviewRecord['state'];
  effort: string | null;
  verdict: string | null;
  findings: { p0: number; p1: number; p2: number; p3: number } | null;
  url: string | null;
  blockedBy: string | null;
  askedBy: string | null;
}

/** One journal entry to one review, or null when it is not a v1 record. The format's home is `parseRecord` in the desk's review ledger. */
export function parseReview(e: Pick<Entry, 'at' | 'text' | 'tags'>): Review | null {
  if (!e.tags?.includes(REVIEW_TAG)) return null;
  const r = parseRecord(e.text);
  if (!r || !(REVIEW_STATES as readonly string[]).includes(r.state)) return null;
  return {
    at: e.at,
    repo: r.repo,
    pr: r.pr,
    headSha: r.sha,
    reviewer: r.by,
    type: r.type,
    state: r.state,
    effort: r.effort ?? null,
    verdict: r.verdict ?? null,
    findings: r.p ?? null,
    url: r.url ?? null,
    blockedBy: r.blockedBy ?? null,
    askedBy: r.requestedBy ?? null,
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
  const { entries } = await readEntries(cfg, READ_LIMIT, { since });
  const tagged = entries.filter((e) => e.tags?.includes(REVIEW_TAG));
  const reviews = tagged.map(parseReview).filter((r): r is Review => r !== null);
  return { reviews, read: entries.length, tagged: tagged.length, unparsed: tagged.length - reviews.length, truncated: entries.length >= READ_LIMIT };
}

/** The newest record for each PR, head, review type and reviewer, so a requested then done sequence reads as done. */
export function latestPerReviewer(reviews: Review[]): Review[] {
  const best = new Map<string, Review>();
  for (const r of reviews) {
    const k = `${r.repo}#${r.pr}|${r.headSha}|${r.type}|${r.reviewer}`;
    const cur = best.get(k);
    if (!cur || Date.parse(r.at) > Date.parse(cur.at)) best.set(k, r);
  }
  return [...best.values()];
}

export function reviewsTool(cfg: HippocampusConfig): LabTool {
  const input = z.strictObject({
    repo: z.string().regex(/^[\w.-]{1,60}$/).optional().describe('Only reviews of this repo, such as reflex'),
    pr: z.number().int().min(1).optional().describe('Only reviews of this PR number (use with repo)'),
    reviewer: z.string().regex(/^[\w .-]{1,40}$/).optional().describe('Only this reviewer, such as codex or claude'),
    state: z.enum(REVIEW_STATES).optional(),
    since_days: z.number().int().min(1).max(60).optional().describe('How far back, default 14, at most 60'),
    limit: z.number().int().min(1).max(50).optional().describe('Most reviews, default 20, at most 50'),
  });
  return {
    name: 'lab_reviews',
    description:
      'List the code reviews the lab recorded, newest first, from the review ledger in the Hippocampus journal: repo, PR, the head sha reviewed, reviewer, review type (R0 to R6), state ' +
      '(requested, queued, done, failed, rate_limited), verdict, finding counts p0 to p3 and a link. Filter by repo, pr, reviewer or state. ' +
      '`score` compares each Qwen verdict with Codex, or Claude, on the same head, beside what always blocking would have agreed on. ' +
      'It holds verdicts and counts, never the review text. A review of an older head does not cover a newer push: compare head_sha with the PR head.',
    input,
    async run(i: z.infer<typeof input>) {
      const days = i.since_days ?? 14;
      const limit = i.limit ?? 20;
      const since = new Date((cfg.now ?? Date.now)() - days * 86_400_000).toISOString();
      const r = await readReviews(cfg, since);
      const rows = r.reviews
        .filter((x) => (!i.repo || x.repo === i.repo) && (!i.pr || x.pr === i.pr) && (!i.reviewer || x.reviewer === i.reviewer) && (!i.state || x.state === i.state))
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
      if (r.truncated) {
        // Older entries may sit beyond the read; a zero or a short list is then not complete.
        if (rows.length === 0) throw new LabToolError(`the journal read hit its ${READ_LIMIT} entry limit and none matched; narrow since_days to read fewer entries`);
      }
      return {
        source: `Hippocampus journal: read ${r.read} entries over ${days} d, ${r.tagged} tagged ${REVIEW_TAG}, ${r.unparsed} did not parse, ${rows.length} matched, ${Math.min(rows.length, limit)} shown${r.truncated ? `; READ HIT ITS ${READ_LIMIT} ENTRY LIMIT, older reviews may be missing` : ''}`,
        // The score pairs reviewers, so it reads every reviewer and state of the chosen repo and PR.
        data: { truncated: r.truncated, score: scoreReviews(r.reviews.filter((x) => (!i.repo || x.repo === i.repo) && (!i.pr || x.pr === i.pr))), reviews: rows.slice(0, limit) },
      };
    },
  };
}

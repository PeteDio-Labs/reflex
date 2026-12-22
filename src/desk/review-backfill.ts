/**
 * One-time backfill of the review ledger from GitHub (CHG-0024, PET-1210).
 *
 * WHY. The ledger starts empty on the day it ships, but Codex reviews of earlier PRs are on GitHub. This
 * reads them and writes one `done` record each, as the desk's own ledger caller, so Hippocampus keeps
 * them under the `desk` author and the nightly tidy never sends them to Qwen.
 *
 * ⚠ IT SAYS WHAT IT READ. The result counts PRs read, Codex reviews seen, records written, skipped as
 * already written, and failed, and `complete` is false for a repository whose PR list hit the page bound.
 * A run that read nothing is reported as that, never as "0 to write".
 *
 * ⚠ A SECOND RUN WRITES NOTHING NEW. The desk store remembers each review it wrote, by repo, PR and
 * review URL, and marks a review only after the journal accepted its record.
 *
 * ⚠ VERDICTS AND COUNTS ONLY. The counts come from the `[P0]` to `[P3]` markers in a review's body, and
 * the body itself goes nowhere. The type is `legacy`: these reviews ran before the types existed.
 */
import { codexReviews } from './codex.js';
import type { GitHubApp, Review } from './github.js';
import type { DeskStore } from './store.js';
import type { ReviewLedger } from './review-ledger.js';

export interface BackfillResult {
  repos: number;
  prsRead: number;
  reviewsSeen: number;
  written: number;
  skipped: number;
  failed: number;
  incompleteRepos: string[];
}

export function severityCounts(body: string): { p0: number; p1: number; p2: number; p3: number } {
  const n = (sev: number) => (body.match(new RegExp(`\\[P${sev}\\]`, 'g')) ?? []).length;
  return { p0: n(0), p1: n(1), p2: n(2), p3: n(3) };
}

export interface BackfillDeps {
  github: Pick<GitHubApp, 'listRecentPulls' | 'listReviews'>;
  ledger: ReviewLedger;
  store: Pick<DeskStore, 'backfilled' | 'markBackfilled'>;
  repos: string[];
  days: number;
  now?: () => Date;
  log: { info(m: string): void; warn(m: string): void };
}

export async function backfillReviews(d: BackfillDeps): Promise<BackfillResult> {
  const since = new Date((d.now?.() ?? new Date()).getTime() - d.days * 86_400_000).toISOString();
  const r: BackfillResult = { repos: 0, prsRead: 0, reviewsSeen: 0, written: 0, skipped: 0, failed: 0, incompleteRepos: [] };
  for (const repo of d.repos) {
    let list;
    try {
      list = await d.github.listRecentPulls(repo, since);
    } catch (err) {
      r.failed++;
      d.log.warn(`review backfill: could not list ${repo}: ${String(err).slice(0, 160)}`);
      continue;
    }
    r.repos++;
    if (!list.complete) r.incompleteRepos.push(repo);
    for (const p of list.pulls) {
      let reviews: Review[];
      try {
        reviews = await d.github.listReviews(repo, p.number);
      } catch (err) {
        r.failed++;
        d.log.warn(`review backfill: could not read ${repo}#${p.number}: ${String(err).slice(0, 160)}`);
        continue;
      }
      r.prsRead++;
      for (const rev of reviews) {
        const codex = codexReviews([rev])[0];
        if (!codex || Date.parse(rev.submittedAt) < Date.parse(since)) continue;
        r.reviewsSeen++;
        // A review with no commit cannot make a record, and retrying it every start would never clear it.
        if (!codex.commitId) {
          r.skipped++;
          continue;
        }
        const key = `${repo}#${p.number}:${rev.id}`;
        if (d.store.backfilled(key)) {
          r.skipped++;
          continue;
        }
        const ok = await d.ledger.record({
          repo,
          pr: p.number,
          sha: codex.commitId,
          by: 'codex',
          type: 'legacy',
          state: 'done',
          verdict: codex.verdict,
          p: severityCounts(rev.body),
          url: codex.url,
          requestedBy: 'backfill',
        });
        if (ok) {
          d.store.markBackfilled(key);
          r.written++;
        } else {
          r.failed++;
        }
      }
    }
  }
  d.log.info(
    `review backfill: read ${r.prsRead} PRs in ${r.repos} repos over ${d.days} days; ${r.reviewsSeen} Codex reviews; wrote ${r.written}, skipped ${r.skipped}, failed ${r.failed}` +
      (r.incompleteRepos.length ? `; PR list may be partial for ${r.incompleteRepos.join(', ')}` : ''),
  );
  return r;
}

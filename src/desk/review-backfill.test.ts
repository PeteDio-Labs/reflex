import { describe, expect, it } from 'bun:test';
import { backfillReviews, severityCounts } from './review-backfill.js';
import type { ReviewRecord } from './review-ledger.js';
import type { Review } from './github.js';

const log = { info() {}, warn() {} };
const now = () => new Date('2026-12-22T12:00:00Z');
const codex = (id: number, body: string, at: string): Review => ({ id, author: 'petedio-codex-review[bot]', commitId: 'a'.repeat(40), state: 'COMMENTED', body, htmlUrl: `https://github.com/o/r/pull/7#pullrequestreview-${id}`, submittedAt: at });
const human = (id: number): Review => ({ id, author: 'petedillo', commitId: 'b'.repeat(40), state: 'COMMENTED', body: '## Codex review: Changes requested', htmlUrl: 'u', submittedAt: '2026-12-21T00:00:00Z' });

function setup(opts: { ok?: boolean } = {}) {
  const written: ReviewRecord[] = [];
  const seen = new Set<string>();
  const deps = {
    github: {
      listRecentPulls: async () => ({ pulls: [{ number: 7, updatedAt: '2026-12-21T00:00:00Z' }], complete: true }),
      listReviews: async () => [
        codex(1, '## Codex review: Changes requested\n\n**[P1] x**\n**[P2] y**', '2026-12-21T01:00:00Z'),
        codex(2, '## Codex review: No blocking findings\n', '2026-12-21T02:00:00Z'),
        codex(3, '## Codex review: No blocking findings\n', '2026-11-01T00:00:00Z'),
        human(4),
      ],
    },
    ledger: { record: async (r: ReviewRecord) => { if (opts.ok === false) return false; written.push(r); return true; } },
    store: { backfilled: (k: string) => seen.has(k), markBackfilled: (k: string) => { seen.add(k); } },
    repos: ['reflex'], days: 10, now, log,
  };
  return { deps, written };
}

describe('review backfill', () => {
  it('counts severities from the markers and nothing else', () => {
    expect(severityCounts('[P1] a [P1] b [P3] c')).toEqual({ p0: 0, p1: 2, p2: 0, p3: 1 });
  });
  it('writes one done record per Codex review in the window, and reports what it read', async () => {
    const { deps, written } = setup();
    const r = await backfillReviews(deps);
    expect(r).toMatchObject({ repos: 1, prsRead: 1, reviewsSeen: 2, written: 2, skipped: 0, failed: 0 });
    expect(written.map((x) => x.verdict)).toEqual(['changes-requested', 'no-blocking']);
    expect(written[0]).toMatchObject({ by: 'codex', type: 'legacy', state: 'done', requestedBy: 'backfill', p: { p0: 0, p1: 1, p2: 1, p3: 0 } });
  });
  it('writes nothing a second time', async () => {
    const { deps, written } = setup();
    await backfillReviews(deps);
    const again = await backfillReviews(deps);
    expect(again).toMatchObject({ written: 0, skipped: 2 });
    expect(written.length).toBe(2);
  });
  it('counts a refused write as failed and leaves it unmarked for the next run', async () => {
    const { deps } = setup({ ok: false });
    const r = await backfillReviews(deps);
    expect(r).toMatchObject({ written: 0, failed: 2 });
    expect(deps.store.backfilled('reflex#7:1')).toBe(false);
  });
  it('says a repository list may be partial', async () => {
    const { deps } = setup();
    deps.github.listRecentPulls = async () => ({ pulls: [], complete: false });
    const r = await backfillReviews(deps);
    expect(r.incompleteRepos).toEqual(['reflex']);
  });
});

describe('review backfill with a review that has no commit', () => {
  it('skips it instead of failing on every start', async () => {
    const { deps, written } = setup();
    deps.github.listReviews = async () => [{ ...codex(9, '## Codex review: No blocking findings\n', '2026-12-21T02:00:00Z'), commitId: '' }];
    const r = await backfillReviews(deps);
    expect(r).toMatchObject({ reviewsSeen: 1, written: 0, skipped: 1, failed: 0 });
    expect(written.length).toBe(0);
  });
});

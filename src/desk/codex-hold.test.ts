import { describe, expect, it } from 'bun:test';
import { CodexQueue } from './codex.js';
import { CodexQuotaWatch, blockedUntil } from './codex-quota.js';
import { decide, type Facts } from './decide.js';
import { CodexReviewRequests } from './review-requests.js';

/** The shape codex-quota prints on 248, copied from a desk comment. */
const REFUSED = `plan: plus
checked 2 window(s): 5-hour, weekly
5-hour: 0% used, limit 100%, resets 2026-12-23 08:44 PM ET (ok) [primary]
weekly: 100% used, limit 100%, resets 2026-12-26 04:58 PM ET (over) [secondary]
OpenAI reports the limit reached: rate_limit_reached
BLOCKED BY: weekly

codex-quota: refusing the run
codex-review: codex-quota refused the run (exit 1).`;
const NOW = Date.parse('2026-12-23T21:00:00Z');
const RESET = '2026-12-26T21:58:00.000Z';

describe('Codex quota hold', () => {
  it('reads the reset of the window that refused, in ET or UTC, and nothing from an odd answer', () => {
    expect(new Date(blockedUntil(REFUSED, NOW)!).toISOString()).toBe(RESET);
    expect(new Date(blockedUntil('weekly: 100% used, limit 100%, resets 2026-12-26 21:58 UTC (over)\nBLOCKED BY: weekly', NOW)!).toISOString()).toBe(RESET);
    expect(blockedUntil('BLOCKED BY: weekly', NOW)).toBeNull();
    expect(blockedUntil(REFUSED, Date.parse(RESET) + 1)).toBeNull();
  });

  it('runs one call, holds the rest until the reset, and lets them through after it', async () => {
    let now = NOW;
    let calls = 0;
    const watch = new CodexQuotaWatch(() => new Date(now));
    const queue = new CodexQueue({ target: 'c@h', keyPath: 'k', knownHostsPath: 'kh', timeoutMs: 1, onRun: (r) => watch.note(r), hold: () => watch.heldUntil(), spawn: async () => (calls++, { exitCode: 1, output: REFUSED }) });
    const [first, second] = await Promise.all([queue.enqueue('reflex', 1, 'high'), queue.enqueue('reflex', 2, 'high')]);
    expect(first.heldUntil).toBe(RESET);
    expect(second.heldUntil).toBe(RESET);
    expect(calls).toBe(1);
    expect(watch.snapshot().limits).toHaveLength(2);
    now = Date.parse(RESET) + 1;
    await queue.enqueue('reflex', 2, 'high');
    expect(calls).toBe(2);
  });

  it('the desk waits on a held head and queues it at the reset, with no limit on tries', () => {
    const sha = 'a'.repeat(40);
    const memory = { queuedSha: sha, queueFailedSha: sha, queueTries: 3, queueHeldUntil: RESET };
    const facts = (now: number): Facts => ({
      pull: { number: 1, title: 't', state: 'open', merged: false, draft: false, headSha: sha, baseRef: 'main', author: 'a', body: '', labels: [], mergeable: true, mergeableState: 'clean', headRepo: 'o/reflex' },
      repoFullName: 'o/reflex', defaultBranch: 'main', authors: new Set(['a']), noCi: false, classification: { tier: 2, reasons: [] }, codex: [], checks: { total: 1, passed: 1, failed: [], pending: [] }, unresolvedThreads: 0, memory, now,
    }) as unknown as Facts;
    expect(decide(facts(NOW))).toMatchObject({ kind: 'wait', reason: `Codex is out of quota; the desk queues it again after ${RESET}` });
    expect(decide(facts(Date.parse(RESET)))).toMatchObject({ kind: 'queue', sha });
    // A restart after the hold began releases it.
    const restarted = { ...facts(NOW), memory: { ...memory, queueFailedAt: new Date(NOW - 1000).toISOString() }, codexReleasedAt: NOW };
    expect(decide(restarted)).toMatchObject({ kind: 'queue', sha });
  });

  it('asks again at the reset through the same checks, so a merged PR spends no run', async () => {
    const done: number[] = [];
    let calls = 0;
    let state = 'open';
    const requests = new CodexReviewRequests({
      queue: { enqueue: async () => (calls++, { ok: false, exitCode: null, tail: 'held', heldUntil: new Date(Date.now() + 20).toISOString() }) },
      github: { getPull: async () => ({ state, merged: false, headSha: 'b'.repeat(40) }) as never, listReviews: async () => [] },
      repos: ['reflex'],
      log: { info: () => {}, warn: () => {}, error: () => {} },
      saved: { codexPending: () => [], codexSave: () => {}, codexDone: (_r, n) => void done.push(n) },
    });
    await requests.request('reflex', 5, 'high');
    state = 'closed';
    await Bun.sleep(60);
    expect(calls).toBe(1);
    expect(done).toEqual([5]);
  });

  it('keeps a thread request saved and reports it held', async () => {
    const done: number[] = [];
    let calls = 0;
    const requests = new CodexReviewRequests({
      queue: { enqueue: async () => (calls++, { ok: false, exitCode: null, tail: 'held', heldUntil: new Date(Date.now() + 3_600_000).toISOString() }) },
      github: { getPull: async () => ({ state: 'open', merged: false, headSha: 'b'.repeat(40) }) as never, listReviews: async () => [] },
      repos: ['reflex'],
      log: { info: () => {}, warn: () => {}, error: () => {} },
      saved: { codexPending: () => [], codexSave: () => {}, codexDone: (_r, n) => void done.push(n) },
    });
    await requests.request('reflex', 5, 'high');
    await Bun.sleep(5);
    const again = await requests.request('reflex', 5, 'high');
    expect(again).toMatchObject({ kind: 'already-queued', request: { state: 'rate_limited' } });
    expect(calls).toBe(1);
    expect(done).toEqual([]);
  });
});

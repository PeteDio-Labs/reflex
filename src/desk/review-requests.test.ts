import { describe, expect, it } from 'bun:test';
import { CodexReviewRequests, parseQuota } from './review-requests.js';
import { CODEX_LOGIN } from './codex.js';
import { DeskStore } from './store.js';
import type { QueueResult } from './codex.js';

const log = { info() {}, warn() {}, error() {} };
const review = (commitId: string, first = '## Codex review: No blocking findings') => ({
  id: 1, author: CODEX_LOGIN, commitId, state: 'COMMENTED', body: `${first}\nbody`, htmlUrl: 'https://x/r/1', submittedAt: '2026-11-15T00:00:00Z',
});

function setup(opts: { onQueued?: (repo: string, pr: number, sha: string) => void; open?: boolean; head?: string; reviews?: ReturnType<typeof review>[]; result?: QueueResult; afterRun?: () => void; saved?: DeskStore } = {}) {
  let head = opts.head ?? 'aaaaaaa1';
  const reviews = [...(opts.reviews ?? [])];
  const calls: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const queue = {
    enqueue: async (repo: string, n: number, effort: string): Promise<QueueResult> => {
      calls.push(`${repo} ${n} ${effort}`);
      await gate;
      opts.afterRun?.();
      return opts.result ?? { ok: true, exitCode: 0, tail: '' };
    },
  };
  const github = {
    getPull: async () => ({ state: opts.open === false ? 'closed' : 'open', merged: false, headSha: head }) as never,
    listReviews: async () => reviews as never,
  };
  const reqs = new CodexReviewRequests({ queue, github, repos: ['petedio-iac', 'pete-bot'], log, onQueued: opts.onQueued, saved: opts.saved });
  return { reqs, calls, release, reviews, setHead: (h: string) => (head = h) };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('request', () => {
  it('refuses a repository that is not on the desk list, before it reads GitHub', async () => {
    const { reqs, calls } = setup();
    expect(await reqs.request('petedio-usaa', 1)).toEqual({ kind: 'refused', reason: expect.stringContaining('not on the desk') });
    expect(calls).toEqual([]);
  });

  it('refuses a PR that is not open', async () => {
    const { reqs } = setup({ open: false });
    expect((await reqs.request('petedio-iac', 5)).kind).toBe('refused');
  });

  it('returns the existing verdict when the head already has a Codex review', async () => {
    const { reqs, calls } = setup({ reviews: [review('aaaaaaa1', '## Codex review: Changes requested')] });
    const out = await reqs.request('petedio-iac', 5);
    expect(out.kind).toBe('already-reviewed');
    expect(out.kind === 'already-reviewed' && out.review.verdict).toBe('changes-requested');
    expect(calls).toEqual([]);
  });

  it('queues once per head, and says so for a repeat', async () => {
    const { reqs, calls, release } = setup();
    expect((await reqs.request('petedio-iac', 5, 'high')).kind).toBe('queued');
    expect((await reqs.request('petedio-iac', 5)).kind).toBe('already-queued');
    release();
    await settle();
    expect(calls).toEqual(['petedio-iac 5 high']);
  });
});

describe('the second-opinion mark', () => {
  it('is saved once, before the queue call, and not for a refused or already-reviewed request', async () => {
    const marks: string[] = [];
    const s = setup({ onQueued: (r, n, sha) => marks.push(`${r}#${n}@${sha}`) });
    await s.reqs.request('petedio-usaa', 5);
    expect(marks).toEqual([]);
    await s.reqs.request('petedio-iac', 5);
    expect(marks).toEqual(['petedio-iac#5@aaaaaaa1']);
    const done = setup({ reviews: [review('aaaaaaa1')], onQueued: (r) => marks.push(r) });
    await done.reqs.request('petedio-iac', 6);
    expect(marks).toHaveLength(1);
  });
});

describe('concurrency', () => {
  it('queues one review when two requests for the same head arrive together', async () => {
    const { reqs, calls, release } = setup();
    const [a, b] = await Promise.all([reqs.request('petedio-iac', 5), reqs.request('petedio-iac', 5)]);
    expect([a.kind, b.kind].sort()).toEqual(['already-queued', 'queued']);
    release();
    await settle();
    expect(calls).toHaveLength(1);
  });
});

describe('result', () => {
  it('is done only when a Codex review of the head appeared', async () => {
    const s = setup();
    await s.reqs.request('petedio-iac', 5);
    s.reviews.push(review('aaaaaaa1'));
    s.release();
    await settle();
    const st = await s.reqs.status('petedio-iac', 5);
    expect(st.request).toMatchObject({ state: 'done', detail: 'no-blocking' });
    expect(st.reviews[0]).toMatchObject({ onHead: true });
  });

  it('is failed when the gate exits 0 and no review appeared', async () => {
    const s = setup();
    await s.reqs.request('petedio-iac', 5);
    s.release();
    await settle();
    expect((await s.reqs.status('petedio-iac', 5)).request).toMatchObject({ state: 'failed', detail: expect.stringContaining('no Codex review') });
  });

  it('says the head moved when a push landed during the run', async () => {
    const s = setup();
    await s.reqs.request('petedio-iac', 5);
    s.setHead('bbbbbbb2');
    s.release();
    await settle();
    expect((await s.reqs.status('petedio-iac', 5)).request?.detail).toContain('head moved');
  });

  it('reports a quota refusal as rate_limited, apart from other failures', async () => {
    const quota = setup({ result: { ok: false, exitCode: 3, tail: 'error: rate_limit_reached, try later' } });
    await quota.reqs.request('petedio-iac', 5);
    quota.release();
    await settle();
    expect((await quota.reqs.status('petedio-iac', 5)).request).toMatchObject({ state: 'rate_limited' });

    const named = setup({ result: { ok: false, exitCode: 1, tail: '5-hour: 100% used, limit 100%, resets 2026-12-11 09:40 AM ET (over) [primary]\nweekly: 85% used, limit 100%, resets 2026-12-16 12:46 AM ET (ok) [secondary]\nOpenAI reports the limit reached: rate_limit_reached\nBLOCKED BY: 5-hour' } });
    await named.reqs.request('petedio-iac', 5);
    named.release();
    await settle();
    const req = (await named.reqs.status('petedio-iac', 5)).request;
    expect(req).toMatchObject({ state: 'rate_limited', blockedBy: '5-hour' });
    expect(req?.limits).toHaveLength(2);
    expect(req?.detail).toContain('blocked by 5-hour');
    expect(parseQuota('weekly: 99.5% used, limit 99.5%, resets x (over)\nBLOCKED BY: weekly')).toEqual({ blockedBy: 'weekly', limits: ['weekly: 99.5% used, limit 99.5%, resets x (over)'] });
    expect(parseQuota('rate_limit_reached')).toEqual({ blockedBy: undefined, limits: [] });

    const other = setup({ result: { ok: false, exitCode: 255, tail: 'ssh: connect refused' } });
    await other.reqs.request('petedio-iac', 5);
    other.release();
    await settle();
    const failed = (await other.reqs.status('petedio-iac', 5)).request;
    expect(failed).toMatchObject({ state: 'failed' });
    expect(failed?.blockedBy).toBeUndefined();
    expect(failed?.limits).toBeUndefined();
  });

  it('allows a new request after a failure', async () => {
    const s = setup({ result: { ok: false, exitCode: 1, tail: 'x' } });
    await s.reqs.request('petedio-iac', 5);
    s.release();
    await settle();
    expect((await s.reqs.request('petedio-iac', 5)).kind).toBe('queued');
  });
});

describe('a restart (PET-1143)', () => {
  it('queues an unfinished request again, and forgets it once it has a result', async () => {
    const saved = new DeskStore(':memory:');
    await setup({ saved }).reqs.request('petedio-iac', 5, 'high');
    const next = setup({ saved });
    expect(await next.reqs.resume()).toEqual({ read: 1, queued: 1, settled: 0, dropped: 0, failed: 0 });
    next.release();
    await settle();
    expect(next.calls).toEqual(['petedio-iac 5 high']);
    expect(saved.codexPending()).toEqual([]);
  });

  it('drops a day-old request, and settles one that was reviewed meanwhile', async () => {
    const saved = new DeskStore(':memory:');
    saved.codexSave({ repo: 'petedio-iac', n: 5, effort: 'medium', sha: 'aaaaaaa1', since: '2000-01-01T00:00:00Z' });
    saved.codexSave({ repo: 'pete-bot', n: 6, effort: 'medium', sha: 'aaaaaaa1', since: new Date().toISOString() });
    const { reqs, calls } = setup({ saved, reviews: [review('aaaaaaa1')] });
    expect(await reqs.resume()).toEqual({ read: 2, queued: 0, settled: 1, dropped: 1, failed: 0 });
    expect(calls).toEqual([]);
    expect(saved.codexPending()).toEqual([]);
  });

  it('says nothing is queued when no request and no review exist', async () => {
    const { reqs } = setup();
    expect((await reqs.status('petedio-iac', 5)).note).toContain('request it again');
  });
});

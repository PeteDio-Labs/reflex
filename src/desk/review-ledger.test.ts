import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { encodeRecord, hippocampusLedger, parseRecord, type ReviewRecord } from './review-ledger.js';

const rec: ReviewRecord = {
  repo: 'petedio-iac', pr: 970, sha: 'c76d2d840bb8', by: 'codex', type: 'R3', state: 'done', effort: 'medium',
  verdict: 'changes-requested', p: { p0: 0, p1: 1, p2: 1, p3: 0 }, url: 'https://github.com/PeteDio-Labs/petedio-iac/pull/970#pullrequestreview-1',
};
const log = { info() {}, warn() {} };

describe('review ledger record', () => {
  it('round-trips through its one-line form', () => {
    const text = encodeRecord(rec);
    expect(text.includes('\n')).toBe(false);
    expect(parseRecord(text)).toEqual(rec);
  });
  it('keeps 12 characters of the SHA, so Hippocampus does not refuse the entry as a credential', () => {
    const text = encodeRecord({ ...rec, sha: 'a1b2c3d4e5f6'.repeat(4).slice(0, 40) });
    expect(text).toContain('sha=a1b2c3d4e5f6 ');
    // The scrubber in hippocampus/src/scrub.ts refuses [A-Fa-f0-9]{40,}, and a long base64-like run of 48 or more.
    expect(/[A-Fa-f0-9]{40,}/.test(text)).toBe(false);
    expect(/[A-Za-z0-9+/_-]{48,}/.test(text)).toBe(false);
    expect(parseRecord(text)?.sha).toBe('a1b2c3d4e5f6');
  });
  it('writes - for a field with no value and reads it back as absent', () => {
    const queued = { repo: 'reflex', pr: 3, sha: 'ABCDEF1', by: 'codex', type: 'R3', state: 'queued' as const };
    const text = encodeRecord(queued);
    expect(text).toContain('verdict=-');
    expect(parseRecord(text)).toEqual({ ...queued, sha: 'abcdef1' });
  });
  it('refuses a SHA that is not hex and a value that would break the line', () => {
    expect(() => encodeRecord({ ...rec, sha: 'not-a-sha' })).toThrow();
    expect(() => encodeRecord({ ...rec, requestedBy: 'a b"c' })).toThrow();
  });
  it('ignores text that is not a v1 review record', () => {
    expect(parseRecord('a journal note')).toBeNull();
    expect(parseRecord('REVIEW v=2 repo=a pr=1')).toBeNull();
    expect(parseRecord('REVIEW v=1 repo=a pr=zero sha=abcdef1 by=x type=R3 state=done')).toBeNull();
  });
});

describe('hippocampus ledger writer', () => {
  it('posts the record tagged review and reports true', async () => {
    let seen: { url: string; auth: string | null; body: { text: string; tags: string[] } } | null = null;
    const f = (async (url: string, init: RequestInit) => {
      seen = { url, auth: new Headers(init.headers).get('authorization'), body: JSON.parse(String(init.body)) };
      return new Response('{}', { status: 201 });
    }) as unknown as typeof fetch;
    const l = hippocampusLedger({ baseUrl: 'http://h:8530', token: 't', fetch: f, log });
    expect(await l.record(rec)).toBe(true);
    expect(seen!.url).toBe('http://h:8530/v1/journal');
    expect(seen!.auth).toBe('Bearer t');
    expect(seen!.body.tags).toContain('review');
    expect(parseRecord(seen!.body.text)).toEqual(rec);
  });
  it('returns false and does not throw when the journal fails or refuses', async () => {
    const down = (async () => { throw new Error('connect refused'); }) as unknown as typeof fetch;
    const no = (async () => new Response('', { status: 403 })) as unknown as typeof fetch;
    expect(await hippocampusLedger({ baseUrl: 'http://h', token: 't', fetch: down, log }).record(rec)).toBe(false);
    expect(await hippocampusLedger({ baseUrl: 'http://h', token: 't', fetch: no, log }).record(rec)).toBe(false);
  });
  it('refuses to start with no token', () => {
    expect(() => hippocampusLedger({ baseUrl: 'http://h', token: '', log })).toThrow(/DESK_LEDGER_TOKEN/);
  });
});

describe('the ledger stays out of Qwen', () => {
  it('qwen.ts does not import the ledger', () => {
    expect(readFileSync(new URL('./qwen.ts', import.meta.url), 'utf8')).not.toMatch(/review-ledger/);
  });
});

describe('Codex requests write to the ledger', () => {
  it('records queued then done, and a ledger failure does not change the request', async () => {
    const { CodexReviewRequests } = await import('./review-requests.js');
    const seen: ReviewRecord[] = [];
    const sha = 'a'.repeat(40);
    const reviews = [] as Array<{ author: string; state: string; body: string; commitId: string; htmlUrl: string; submittedAt: string }>;
    const deps = {
      queue: { enqueue: async () => { reviews.push({ author: 'petedio-codex-review[bot]', state: 'COMMENTED', body: '## Codex review: No blocking findings\n', commitId: sha, htmlUrl: 'https://x/r', submittedAt: '2026-12-21T00:00:00Z' }); return { ok: true as const, tail: '', exitCode: 0 }; } },
      github: { getPull: async () => ({ state: 'open', merged: false, headSha: sha }), listReviews: async () => reviews },
      repos: ['reflex'], log,
      ledger: { record: async (r: ReviewRecord) => { seen.push(r); return false; } },
    } as unknown as ConstructorParameters<typeof CodexReviewRequests>[0];
    const out = await new CodexReviewRequests(deps).request('reflex', 7, 'high');
    expect(out.kind).toBe('queued');
    await new Promise((r) => setTimeout(r, 20));
    expect(seen.map((r) => r.state)).toEqual(['queued', 'done']);
    expect(seen[1]!.verdict).toBe('no-blocking');
    expect(seen[1]!.effort).toBe('high');
  });
});

describe('a rate-limited request carries its window into the record', () => {
  it('writes blocked_by', async () => {
    const { CodexReviewRequests } = await import('./review-requests.js');
    const seen: ReviewRecord[] = [];
    const sha = 'b'.repeat(40);
    const deps = {
      queue: { enqueue: async () => ({ ok: false as const, tail: 'rate_limit_reached\nBLOCKED BY: 5-hour (resets 9pm)', exitCode: 3 }) },
      github: { getPull: async () => ({ state: 'open', merged: false, headSha: sha }), listReviews: async () => [] },
      repos: ['reflex'], log,
      ledger: { record: async (r: ReviewRecord) => { seen.push(r); return true; } },
    } as unknown as ConstructorParameters<typeof CodexReviewRequests>[0];
    await new CodexReviewRequests(deps).request('reflex', 8);
    await new Promise((r) => setTimeout(r, 20));
    const last = seen[seen.length - 1]!;
    expect(last.state).toBe('rate_limited');
    expect(last.blockedBy).toBe('5-hour_resets_9pm');
    expect(parseRecord(encodeRecord(last))).toEqual({ ...last, sha: last.sha.slice(0, 12) });
  });
});

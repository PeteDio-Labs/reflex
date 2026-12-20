import { describe, expect, it } from 'bun:test';
import { catchUpTool, journalAppendTool, journalReadTool } from './hippocampus.js';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
type F = (url: string, init?: RequestInit) => Promise<Response>;
const cfg = (f: F) => ({ baseUrl: 'http://h:8530', token: 'tok', fetch: f as unknown as typeof fetch });

describe('journal_read', () => {
  it('sends the bearer, returns newest first and counts', async () => {
    let seen: { url: string; init?: RequestInit } | undefined;
    const t = journalReadTool(cfg(async (url, init) => {
      seen = { url, init };
      return json({ entries: [{ id: 'a', at: '1', who: 'claude', text: 'old' }, { id: 'b', at: '2', who: 'claude', text: 'new' }], examined: 3 });
    }));
    const out = await t.run({ limit: 5 });
    expect(seen!.url).toBe('http://h:8530/v1/journal?limit=5');
    expect((seen!.init!.headers as Record<string, string>).authorization).toBe('Bearer tok');
    expect((out.data as { entries: Array<{ id: string }> }).entries.map((e) => e.id)).toEqual(['b', 'a']);
    expect(out.source).toContain('2 journal entries');
    expect(out.source).toContain('examined 3');
  });

  it('fails loudly on 401, 500, a bad body', async () => {
    await expect(journalReadTool(cfg(async () => json({}, 401))).run({})).rejects.toThrow('refused the token');
    await expect(journalReadTool(cfg(async () => json({}, 500))).run({})).rejects.toThrow('HTTP 500');
    await expect(journalReadTool(cfg(async () => json({ nope: 1 }))).run({})).rejects.toThrow('no entries field');
  });
});

describe('catch_up', () => {
  it('returns null digest on 404 and says so', async () => {
    const t = catchUpTool(cfg(async (url) => (url.includes('/v1/digest') ? new Response('', { status: 404 }) : json({ entries: [] }))));
    const out = await t.run({});
    expect((out.data as { digest: string | null }).digest).toBeNull();
    expect(out.source).toContain('no digest yet');
  });

  it('returns the digest text when present', async () => {
    const t = catchUpTool(cfg(async (url) => (url.includes('/v1/digest') ? new Response('# digest', { status: 200 }) : json({ entries: [{ id: 'a', at: '1', who: 'claude', text: 'x' }] }))));
    const out = await t.run({});
    expect((out.data as { digest: string }).digest).toBe('# digest');
  });
});

describe('journal_append', () => {
  it('is a write tool and confirms with an id', async () => {
    let body = '';
    const t = journalAppendTool(cfg(async (_u, init) => {
      body = String(init!.body);
      return json({ id: 'z', at: 't' }, 201);
    }));
    expect(t.readOnly).toBe(false);
    const out = await t.run({ text: 'hello', tags: ['lab'] });
    expect(JSON.parse(body)).toEqual({ text: 'hello', tags: ['lab'] });
    expect((out.data as { id: string }).id).toBe('z');
  });

  it('maps 422 and 400, and rejects a missing id', async () => {
    await expect(journalAppendTool(cfg(async () => json({}, 422))).run({ text: 'x' })).rejects.toThrow('looks like it holds a secret');
    await expect(journalAppendTool(cfg(async () => json({}, 400))).run({ text: 'x' })).rejects.toThrow('malformed');
    await expect(journalAppendTool(cfg(async () => json({}, 201))).run({ text: 'x' })).rejects.toThrow('not confirmed');
  });
});

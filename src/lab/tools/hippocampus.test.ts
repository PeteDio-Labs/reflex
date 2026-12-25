import { describe, expect, it } from 'bun:test';
import { catchUpTool, journalAppendTool, journalReadTool, noteReadTool, noteWriteTool, notesListTool } from './hippocampus.js';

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

describe('journal_read filter and paging (PET-1236)', () => {
  const entry = (i: number) => ({ id: `e${i}`, at: String(i), who: 'claude', text: 'x'.repeat(1500) });
  type Out = { entries: Array<{ id: string }>; nextBefore: string | null };
  it('passes tag and before through', async () => {
    let url = '';
    const t = journalReadTool(cfg(async (u) => { url = u; return json({ entries: [], tag: 'to-otto', before: 'abc-1', more: false }); }));
    expect(((await t.run({ tag: 'to-otto', before: 'abc-1' })).data as Out).nextBefore).toBeNull();
    expect(url).toBe('http://h:8530/v1/journal?limit=20&tag=to-otto&before=abc-1');
  });
  it('stops short of the size limit and says where to continue', async () => {
    const t = journalReadTool(cfg(async () => json({ entries: Array.from({ length: 40 }, (_, i) => entry(i)), more: false })));
    const out = await t.run({ limit: 40 });
    const d = out.data as Out;
    expect(Buffer.byteLength(JSON.stringify({ source: out.source, data: d }, null, 1))).toBeLessThan(16 * 1024);
    expect(d.entries[0]!.id).toBe('e39');
    expect(d.nextBefore).toBe(d.entries.at(-1)!.id);
    expect(out.source).toContain(`${40 - d.entries.length} more left out for size`);
  });
  it('counts bytes, so wide characters cannot overrun the cap, and keeps muse behind `space`', async () => {
    const t = journalReadTool(cfg(async () => json({ entries: Array.from({ length: 40 }, (_, i) => ({ id: `e${i}`, at: '1', text: '€'.repeat(1500) })) })));
    const out = await t.run({ limit: 40 });
    expect(Buffer.byteLength(JSON.stringify(out, null, 1))).toBeLessThan(16 * 1024);
    await expect(t.run({ tag: 'muse-chat' })).rejects.toThrow('with `space`');
  });
  it('gives a cursor when the service holds older entries', async () => {
    const t = journalReadTool(cfg(async () => json({ entries: [{ id: 'a', at: '1', text: 'x' }], more: true })));
    expect(((await t.run({})).data as Out).nextBefore).toBe('a');
  });
  it('fails on a service that ignores the filter', async () => {
    const t = journalReadTool(cfg(async () => json({ entries: [] })));
    await expect(t.run({ before: 'abc-1' })).rejects.toThrow('older than this tool');
    await expect(t.run({ tag: 'bus' })).rejects.toThrow('older than this tool');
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

describe('notes', () => {
  it('lists, reads and reports an absent note', async () => {
    const list = notesListTool(cfg(async (url) => { expect(url).toBe('http://h:8530/v1/notes/pedro'); return json({ notes: ['a', 'b'] }); }));
    expect((await list.run({ area: 'pedro' })).source).toContain('2 notes in pedro');
    const read = noteReadTool(cfg(async (url) => (url.endsWith('/x') ? new Response('', { status: 404 }) : new Response('# hi', { status: 200 }))));
    expect((await read.run({ area: 'lab', name: 'y' })).data).toEqual({ area: 'lab', name: 'y', text: '# hi' });
    await expect(read.run({ area: 'lab', name: 'x' })).rejects.toThrow('no note lab/x');
  });

  it('writes with the bearer, is a write tool, and maps refusals without echoing text', async () => {
    let seen: { url: string; init?: RequestInit } | undefined;
    const w = noteWriteTool(cfg(async (url, init) => { seen = { url, init }; return json({ ok: true }); }));
    expect(w.readOnly).toBe(false);
    const out = await w.run({ area: 'pedro', name: 'how-he-works', text: 'Prefers tables.' });
    expect(seen!.url).toBe('http://h:8530/v1/notes/pedro/how-he-works');
    expect(seen!.init!.method).toBe('PUT');
    expect(JSON.stringify(out)).not.toContain('Prefers');
    for (const [status, word] of [[422, 'secret'], [400, 'malformed']] as const) {
      const e = await noteWriteTool(cfg(async () => json({}, status))).run({ area: 'lab', name: 'n', text: 'SECRETTEXT' }).catch((x: Error) => x);
      expect((e as Error).message).toContain(word);
      expect((e as Error).message).not.toContain('SECRETTEXT');
    }
  });

  it('rejects the proposals area and a bad name by schema', () => {
    const t = noteWriteTool(cfg(async () => json({})));
    expect(t.input.safeParse({ area: 'proposals', name: 'a', text: 'x' }).success).toBe(false);
    expect(t.input.safeParse({ area: 'lab', name: '../x', text: 'x' }).success).toBe(false);
  });
});

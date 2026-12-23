import { describe, expect, it } from 'bun:test';
import { runHippocampusTidy } from './hippocampusTidy.js';

const cfg = { baseUrl: 'http://h:8530', tidyToken: 'tidytok' };
const gw = { url: 'http://127.0.0.1:3100', token: 'gwtok' };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });

function fake(opts: { digest?: Response; journal?: unknown; ask?: Response | string; put?: Response }) {
  const seen: Array<{ url: string; method: string; auth: string | null; body?: string }> = [];
  const f = (async (url: string, init?: RequestInit) => {
    const h = (init?.headers ?? {}) as Record<string, string>;
    seen.push({ url, method: init?.method ?? 'GET', auth: h.authorization ?? null, body: init?.body ? String(init.body) : undefined });
    if (url.endsWith('/v1/digest') && (init?.method ?? 'GET') === 'GET') return opts.digest ?? new Response('', { status: 404 });
    if (url.includes('/v1/journal')) return json(opts.journal ?? { entries: [], examined: 0 });
    if (url.includes('3100/v1/ask')) return typeof opts.ask === 'string' ? json({ text: opts.ask }) : (opts.ask ?? json({ text: 'All quiet.' }));
    if (url.endsWith('/v1/digest')) return opts.put ?? json({ ok: true });
    throw new Error(`unexpected ${url}`);
  }) as unknown as typeof fetch;
  return { f, seen };
}

describe('hippocampus tidy', () => {
  it('writes nothing and says so when the journal has no new entries', async () => {
    const { f, seen } = fake({});
    const o = await runHippocampusTidy(cfg, gw, { fetch: f });
    expect(o).toMatchObject({ wrote: false, entries: 0 });
    expect(o.reason).toContain('no entries since the start');
    expect(seen.some((s) => s.method === 'PUT')).toBe(false);
  });

  it('reads since the last digest, asks the gateway as caller hippocampus-tidy, and PUTs with the tidy token', async () => {
    const { f, seen } = fake({
      digest: new Response('# Digest\n\nWritten 2026-12-19T08:15:00.000Z from 2 entries.\n\nold', { status: 200 }),
      journal: { entries: [{ at: '2026-12-20T01:00:00Z', text: 'shipped the box', tags: ['hippocampus'] }], examined: 4 },
    });
    const o = await runHippocampusTidy(cfg, gw, { fetch: f, now: () => new Date('2026-12-21T08:15:00Z') });
    expect(o).toMatchObject({ wrote: true, entries: 1, examined: 4 });
    expect(seen.find((s) => s.url.includes('/v1/journal'))!.url).toContain('since=2026-12-19T08%3A15%3A00.000Z');
    const ask = seen.find((s) => s.url.includes('3100/v1/ask'))!;
    expect(ask.auth).toBe('Bearer gwtok');
    expect(JSON.parse(ask.body!)).toMatchObject({ caller: 'hippocampus-tidy', provider: 'ollama' });
    const put = seen.find((s) => s.method === 'PUT')!;
    expect(put.auth).toBe('Bearer tidytok');
    expect(JSON.parse(put.body!).text).toContain('Written 2026-12-21T08:15:00.000Z from 1 entries.');
  });

  it('reports a credential-like refusal as not written, and fails loudly on every other fault', async () => {
    const journal = { entries: [{ at: '2026-12-20T01:00:00.000Z', text: 'x' }], examined: 1 };
    expect((await runHippocampusTidy(cfg, gw, { fetch: fake({ journal, put: json({}, 422) }).f })).wrote).toBe(false);
    await expect(runHippocampusTidy(cfg, gw, { fetch: fake({ journal, put: json({}, 500) }).f })).rejects.toThrow('HTTP 500');
    await expect(runHippocampusTidy(cfg, gw, { fetch: fake({ journal, ask: json({ text: '  ' }) }).f })).rejects.toThrow('no text');
    await expect(runHippocampusTidy(cfg, gw, { fetch: fake({ journal, ask: json({}, 502) }).f })).rejects.toThrow();
    await expect(runHippocampusTidy(cfg, gw, { fetch: fake({ digest: json({}, 403) }).f })).rejects.toThrow('refused the tidy token');
  });

  it('covers a busy day in one pass, in batches that update one digest', async () => {
    const entries = Array.from({ length: 80 }, (_, i) => ({ at: `2026-12-20T01:${String(i % 60).padStart(2, '0')}:00.000Z`, text: 'x'.repeat(2_000) }));
    const { f, seen } = fake({ journal: { entries, examined: 80 }, ask: 'w'.repeat(12_000) });
    const o = await runHippocampusTidy(cfg, gw, { fetch: f, now: () => new Date('2026-12-21T08:15:00Z') });
    const asks = seen.filter((s) => s.url.includes('3100/v1/ask'));
    expect(asks.length).toBeGreaterThan(1);
    // Thalamus refuses a longer prompt, however long the model's own digest was.
    for (const a of asks) expect((JSON.parse(a.body!).prompt as string).length).toBeLessThanOrEqual(20_000);
    expect(JSON.parse(asks[1]!.body!).prompt).toContain('Digest of the earlier entries');
    expect(o.entries).toBe(80);
    const text = JSON.parse(seen.find((s) => s.method === 'PUT')!.body!).text as string;
    expect(text).toContain('Written 2026-12-21T08:15:00.000Z from 80 entries.');
  });

  it('keeps model authors out of the prompt and copies the newest fact check as written', async () => {
    const journal = {
      entries: [
        { at: '2026-12-19T08:00:00.000Z', text: 'read 9 notes; 1 stale', tags: ['factcheck'], author: 'claude' },
        { at: '2026-12-21T01:00:00.000Z', text: 'codex verdict', author: 'codex' },
      ],
      examined: 2,
    };
    const { f, seen } = fake({ journal });
    await runHippocampusTidy(cfg, gw, { fetch: f, now: () => new Date('2026-12-21T08:15:00Z') });
    expect(JSON.parse(seen.find((s) => s.url.includes('3100/v1/ask'))!.body!).prompt).not.toContain('codex verdict');
    const text = JSON.parse(seen.find((s) => s.method === 'PUT')!.body!).text as string;
    expect(text).toContain('read 9 notes; 1 stale (entry of 2026-12-19T08:00:00.000Z). The last fact check is 2 days old');
  });
});

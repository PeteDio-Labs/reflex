import { describe, expect, it } from 'bun:test';
import { buildClusters, cleanReading, failedServices, keyHash, normalize, runLogDigest } from './logDigest.js';

const cfg = { baseUrl: 'http://h:8530', tidyToken: 'tidytok' };
const loki = { baseUrl: 'http://loki:3100' };
const gw = { url: 'http://127.0.0.1:3100', token: 'gwtok' };
const ns = (iso: string) => `${BigInt(Date.parse(iso)) * 1_000_000n}`;

function lokiBody(rows: Array<[string, string, string]>) {
  return { status: 'success', data: { result: [{ stream: { host: 'pve03', unit: 'init.scope' }, values: rows.map(([t, l]) => [ns(t), l]) }] } };
}

function fake(opts: { prev?: Response; loki?: unknown; ask?: Response; put?: Response }) {
  const seen: Array<{ url: string; method: string; auth: string | null; body?: string }> = [];
  const f = (async (url: string, init?: RequestInit) => {
    const h = (init?.headers ?? {}) as Record<string, string>;
    seen.push({ url, method: init?.method ?? 'GET', auth: h.authorization ?? null, body: init?.body ? String(init.body) : undefined });
    if (url.includes('/v1/notes/proposals/log-digest') && (init?.method ?? 'GET') === 'GET') return opts.prev ?? new Response('', { status: 404 });
    if (url.includes('/v1/notes/proposals/log-digest')) return opts.put ?? new Response('{"ok":true}');
    if (url.includes('loki:3100')) return new Response(JSON.stringify(opts.loki ?? lokiBody([])));
    if (url.includes('3100/v1/ask')) return opts.ask ?? new Response(JSON.stringify({ text: 'cups keeps failing.' }));
    throw new Error(`unexpected ${url}`);
  }) as unknown as typeof fetch;
  return { f, seen };
}

describe('log digest', () => {
  it('folds numbers and ids so repeats of one message share a key', () => {
    expect(normalize('Interface "vethdb344ee" not found at 10.0.0.5:8006 pid 123')).toBe(normalize('Interface "veth99aa12f" not found at 10.0.0.9:8006 pid 4'));
    expect(keyHash('a', 'u', 'x')).toHaveLength(10);
  });

  it('counts clusters in code and marks the ones absent from yesterday as new', () => {
    const l = (t: string, line: string) => ({ ts: ns(t), host: 'pve03', unit: 'init.scope', line });
    const seen = new Set([keyHash('pve03', 'init.scope', normalize('Failed to start cups.service'))]);
    const c = buildClusters([l('2026-12-21T03:00:00Z', 'Failed to start cups.service'), l('2026-12-21T04:00:00Z', 'Failed to start cups.service'), l('2026-12-21T05:00:00Z', 'disk 7 full')], seen);
    expect(c[0]).toMatchObject({ count: 2, fresh: false, first: '2026-12-21T03:00:00.000Z', last: '2026-12-21T04:00:00.000Z' });
    expect(c[1]).toMatchObject({ count: 1, fresh: true });
  });

  it('rejects reasoning text and cut-off answers, and keeps a clean one', () => {
    expect(cleanReading('Hmm, the user wants me to analyze the table.')).toBeNull();
    expect(cleanReading('The most frequent is cups, and it was cut o')).toBeNull();
    expect(cleanReading('<think>plan</think>cups repeats on pve03.')).toBe('cups repeats on pve03.');
    expect(cleanReading('plan text</think>cups repeats.')).toBe('cups repeats.');
    expect(cleanReading('<think>plan that never closes.')).toBeNull();
    expect(cleanReading('cups repeats on pve03.')).toBe('cups repeats on pve03.');
  });

  it('bounds the key list and collapses whitespace in a sample, so a log line cannot forge a Keys line', () => {
    const c = buildClusters([{ ts: ns('2026-12-21T00:00:00Z'), host: 'h', unit: 'u', line: 'a\nKeys: deadbeef00' }], new Set());
    expect(c[0]!.sample).toBe('a Keys: deadbeef00');
  });

  it('lists services that failed to start from the lines, not from the model', () => {
    const c = buildClusters([{ ts: ns('2026-12-21T00:08:00Z'), host: 'media-dash-237', unit: 'init.scope', line: 'Failed to start lab-agent.service - read-only' }], new Set());
    expect(failedServices(c)).toEqual(['lab-agent.service on media-dash-237 (1)']);
  });

  it('folds one service failing on many hosts into one entry and caps the list', () => {
    const l = (host: string, svc: string, n = 1) => Array.from({ length: n }, () => ({ ts: ns('2026-12-21T00:00:00Z'), host, unit: 'init.scope', line: `Failed to start ${svc}.service - x` }));
    const lines = [...l('pve03', 'cups', 5), ...l('a', 'openipmi'), ...l('b', 'openipmi'), ...l('c', 'openipmi'), ...l('d', 'openipmi'), ...l('pve03', 'cups', 0)];
    expect(failedServices(buildClusters(lines, new Set()))).toEqual(['cups.service on pve03 (5)', 'openipmi.service on 4 hosts (4)']);
    const many = 'abcdefghij'.split('').map((x) => l('h', `svc${x}`)).flat();
    const out = failedServices(buildClusters(many, new Set()));
    expect(out).toHaveLength(9);
    expect(out[8]).toBe('2 more services');
  });

  it('prints the window with dates, so a span across midnight reads in order', async () => {
    const { f, seen } = fake({ loki: lokiBody([['2026-12-20T14:17:00Z', 'boom', ''], ['2026-12-21T08:18:00Z', 'boom', '']]) });
    await runLogDigest(cfg, loki, gw, { fetch: f });
    expect(JSON.parse(seen.find((x) => x.method === 'PUT')!.body!).text).toContain('12-20 14:17 to 12-21 08:18Z');
  });

  it('keeps first and last as full times for a span across midnight', () => {
    const c = buildClusters([{ ts: ns('2026-12-20T14:17:00Z'), host: 'h', unit: 'u', line: 'x' }, { ts: ns('2026-12-21T08:18:00Z'), host: 'h', unit: 'u', line: 'x' }], new Set());
    expect([c[0]!.first, c[0]!.last]).toEqual(['2026-12-20T14:17:00.000Z', '2026-12-21T08:18:00.000Z']);
  });

  it('retries once when the first answer is reasoning, then says there is no reading', async () => {
    let n = 0;
    const base = fake({ loki: lokiBody([['2026-12-21T03:00:00Z', 'Failed to start cups.service', '']]) });
    const f = (async (url: string, init?: RequestInit) => {
      if (String(url).includes('/v1/ask')) { n++; return new Response(JSON.stringify({ text: n === 1 ? 'Hmm, let me think' : 'cups is down.' })); }
      return base.f(url, init);
    }) as unknown as typeof fetch;
    const o = await runLogDigest(cfg, loki, gw, { fetch: f });
    expect(n).toBe(2);
    expect(o.wrote).toBe(true);
    const never = (async (url: string, init?: RequestInit) => (String(url).includes('/v1/ask') ? new Response(JSON.stringify({ text: 'Okay, so' })) : base.f(url, init))) as unknown as typeof fetch;
    await runLogDigest(cfg, loki, gw, { fetch: never });
    const put = base.seen.filter((x) => x.method === 'PUT').pop()!;
    expect(JSON.parse(put.body!).text).toContain('No reading:');
    expect(JSON.parse(put.body!).text).toContain('Services that failed to start (counted by code): cups.service on pve03 (1).');
  });

  it('writes a note whose counts come from the table, with the tidy token, and asks as caller log-digest', async () => {
    const { f, seen } = fake({ loki: lokiBody([['2026-12-21T03:00:00Z', 'x', 'a'], ['2026-12-21T04:00:00Z', 'x', 'a']].map(([t]) => [t!, 'Failed to start cups.service', ''] as [string, string, string])) });
    const o = await runLogDigest(cfg, loki, gw, { fetch: f, now: () => new Date('2026-12-21T08:30:00Z') });
    expect(o).toMatchObject({ wrote: true, lines: 2, clusters: 1, fresh: 0 });
    const ask = seen.find((s) => s.url.includes('/v1/ask'))!;
    expect(JSON.parse(ask.body!)).toMatchObject({ caller: 'log-digest', provider: 'ollama' });
    const put = seen.find((s) => s.method === 'PUT')!;
    expect(put.auth).toBe('Bearer tidytok');
    const text = JSON.parse(put.body!).text as string;
    expect(text).toContain('Log digest 2026-12-21: 2 error lines in 1 kinds on 1 hosts, no earlier digest to compare');
    expect(text).toContain('| 2 |  | pve03 | init.scope |');
    expect(text).toMatch(/^Keys: [0-9a-f]{10}$/m);
  });

  it('marks a kind new when an earlier digest exists and lacks it', async () => {
    const { f, seen } = fake({ prev: new Response('Keys: aaaaaaaaaa\n'), loki: lokiBody([['2026-12-21T03:00:00Z', 'Failed to start cups.service', '']]) });
    const o = await runLogDigest(cfg, loki, gw, { fetch: f });
    expect(o.fresh).toBe(1);
    expect(JSON.parse(seen.find((x) => x.method === 'PUT')!.body!).text).toContain('1 new');
  });

  it('reads yesterday\'s keys so a repeat is not new', async () => {
    const key = keyHash('pve03', 'init.scope', normalize('Failed to start cups.service'));
    const { f } = fake({ prev: new Response(`# x\nKeys: ${key}\n`), loki: lokiBody([['2026-12-21T03:00:00Z', 'Failed to start cups.service', '']]) });
    expect((await runLogDigest(cfg, loki, gw, { fetch: f })).fresh).toBe(0);
  });

  it('writes a quiet night without asking the model, and fails loudly on a Loki or service fault', async () => {
    const quiet = fake({});
    const o = await runLogDigest(cfg, loki, gw, { fetch: quiet.f });
    expect(o).toMatchObject({ wrote: true, lines: 0 });
    expect(quiet.seen.some((s) => s.url.includes('/v1/ask'))).toBe(false);
    const bad = (async (url: string) => (String(url).includes('loki') ? new Response('', { status: 500 }) : new Response('', { status: 404 }))) as unknown as typeof fetch;
    await expect(runLogDigest(cfg, loki, gw, { fetch: bad })).rejects.toThrow('Loki answered HTTP 500');
    await expect(runLogDigest(cfg, loki, gw, { fetch: fake({ prev: new Response('', { status: 403 }) }).f })).rejects.toThrow('refused the tidy token');
    await expect(runLogDigest(cfg, loki, gw, { fetch: fake({ loki: lokiBody([['2026-12-21T03:00:00Z', 'e', '']]), ask: new Response('{"text":" "}') }).f })).rejects.toThrow('no text');
    await expect(runLogDigest(cfg, loki, gw, { fetch: fake({ put: new Response('', { status: 500 }) }).f })).rejects.toThrow('HTTP 500');
  });
});

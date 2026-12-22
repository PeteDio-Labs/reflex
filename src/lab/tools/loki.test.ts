import { describe, expect, it, mock } from 'bun:test';
import { countLogsTool, LOKI_LINE_CHARS, LOKI_MAX_LINES, LOKI_RESULT_BYTES, queryLogsTool, traceRequestTool } from './loki.js';
import { inputJsonSchema } from 'petedio-mcp-kit';

const NOW = 1_800_000_000_000;
const ns = (ms: number) => `${ms}000000`;
const reply = (result: unknown[], status = 200) => new Response(JSON.stringify({ status: 'success', data: { result } }), { status });
const cfgWith = (f: unknown) => ({ baseUrl: 'http://loki:3100', fetch: f as typeof fetch, now: () => NOW });
const urlOf = (f: ReturnType<typeof mock>) => new URL(String((f.mock.calls[0] as unknown as [string])[0]));

describe('query_logs stack and app', () => {
  it('selects the media group, one app and the audit events, and returns the labels', async () => {
    const f = mock(async () => reply([{ stream: { stack: 'media', app: 'tracerr', event: 'audit', level: 'info', job: 'journald', host: 'media-dash-237' }, values: [[ns(NOW - 1000), 'WRITE search_missing caller=lab-agent']] }]));
    const t = queryLogsTool(cfgWith(f));
    const res = (await t.run(t.input.parse({ stack: 'media', app: 'tracerr', event: 'audit', level: 'error' }))) as { data: { lines: { app: string; stack: string; event: string }[] } };
    expect(urlOf(f).searchParams.get('query')).toBe('{job=~".+", stack="media", app="tracerr", event="audit", level="error"}');
    expect(res.data.lines[0]).toMatchObject({ stack: 'media', app: 'tracerr', event: 'audit' });
  });
  it('refuses a stack or app that could carry LogQL, and an event other than audit', () => {
    const t = queryLogsTool(cfgWith(mock(async () => reply([]))));
    for (const bad of [{ stack: 'media"}' }, { app: 'A b' }, { app: '1x' }, { event: 'deploy' }]) expect(() => t.input.parse(bad)).toThrow();
  });
});

describe('query_logs', () => {
  it('builds the selector itself, sorts oldest first, redacts and cuts lines', async () => {
    const f = mock(async () =>
      reply([
        { stream: { host: 'media-dash-237', unit: 'pete-bot.service', level: 'err', job: 'journald' }, values: [[ns(NOW - 1000), 'later Bearer abcdefgh12345'], [ns(NOW - 5000), 'x'.repeat(900)]] },
      ]),
    );
    const t = queryLogsTool(cfgWith(f));
    const res = (await t.run(t.input.parse({ host: 'media-dash-237', unit: 'pete-bot.service', level: 'err', text: 'refused' }))) as { source: string; data: { lines: { line: string; at: string }[] } };
    const q = urlOf(f).searchParams;
    expect(q.get('query')).toBe('{job=~".+", host="media-dash-237", unit="pete-bot.service", level="err"} |= "refused"');
    expect(q.get('direction')).toBe('backward');
    expect(Number(q.get('end'))).toBe(NOW * 1e6);
    expect(Number(q.get('end')) - Number(q.get('start'))).toBe(30 * 60_000 * 1e6);
    expect(res.data.lines[0]!.line.length).toBe(LOKI_LINE_CHARS);
    expect(res.data.lines[1]!.line).toBe('later Bearer [redacted]');
    expect(res.source).toContain('2 line(s) from 1 stream(s)');
  });
  it('escapes quotes and backslashes in text, and refuses control characters', async () => {
    const f = mock(async () => reply([]));
    const t = queryLogsTool(cfgWith(f));
    await t.run(t.input.parse({ text: 'a"} |= "b\\c' }));
    expect(urlOf(f).searchParams.get('query')).toBe('{job=~".+"} |= "a\\"} |= \\"b\\\\c"');
    expect(() => t.input.parse({ text: 'line\nbreak' })).toThrow();
  });
  it('refuses bad hosts, units, levels, windows and limits, and an empty filter', async () => {
    const t = queryLogsTool(cfgWith(mock(async () => reply([]))));
    for (const bad of [{ host: 'a"b' }, { host: 'UPPER' }, { unit: 'x y' }, { level: 'loud' }, { text: 'ok', since_minutes: 361 }, { text: 'ok', limit: LOKI_MAX_LINES + 1 }, { request_id: 'short' }, { text: 'ok', extra: 1 }]) {
      expect(() => t.input.parse(bad)).toThrow();
    }
    await expect(t.run(t.input.parse({}))).rejects.toThrow(/at least one of/);
  });
  it('says when the limit was reached', async () => {
    const values = Array.from({ length: 3 }, (_, i) => [ns(NOW - i), `l${i}`]);
    const t = queryLogsTool(cfgWith(mock(async () => reply([{ stream: {}, values }]))));
    const res = await t.run(t.input.parse({ text: 'l0', limit: 3 }));
    expect(res.source).toContain('limit reached');
  });
  it('throws on HTTP errors, a bad body and an unreachable Loki, and never returns empty for them', async () => {
    for (const f of [mock(async () => reply([], 500)), mock(async () => new Response('nope', { status: 200 })), mock(async () => { throw new Error('ECONNREFUSED'); })]) {
      const t = queryLogsTool(cfgWith(f));
      await expect(t.run(t.input.parse({ text: 'ok' }))).rejects.toThrow();
    }
  });
  it('has a JSON schema for MCP listing', () => {
    expect(inputJsonSchema(queryLogsTool(cfgWith(mock())).input)).toMatchObject({ type: 'object' });
    expect(inputJsonSchema(traceRequestTool(cfgWith(mock())).input)).toMatchObject({ type: 'object', required: ['request_id'] });
  });
});

describe('output budget and guards', () => {
  it('drops the oldest lines, never the newest, when the result is too large', async () => {
    const values = Array.from({ length: 50 }, (_, i) => [ns(NOW - (50 - i) * 1000), `line${String(i).padStart(2, '0')} ${'y'.repeat(300)}`]);
    const t = queryLogsTool(cfgWith(mock(async () => reply([{ stream: { host: 'h' }, values }]))));
    const res = (await t.run(t.input.parse({ text: 'line', limit: 50 }))) as { source: string; data: { lines: { line: string }[] } };
    const kept = res.data.lines;
    expect(kept.length).toBeLessThan(50);
    expect(kept[kept.length - 1]!.line.startsWith('line49')).toBe(true);
    expect(JSON.stringify(res.data).length).toBeLessThanOrEqual(LOKI_RESULT_BYTES);
    expect(res.source).toMatch(/\d+ oldest line\(s\) dropped/);
  });
  it('refuses a text that looks like a credential', async () => {
    const t = queryLogsTool(cfgWith(mock(async () => reply([]))));
    await expect(t.run(t.input.parse({ text: 'password=guess1' }))).rejects.toThrow(/looks like a credential/);
    await expect(t.run(t.input.parse({ text: 'connection refused' }))).resolves.toBeDefined();
  });
  it('throws a clear error on a bad timestamp', async () => {
    const t = queryLogsTool(cfgWith(mock(async () => reply([{ stream: {}, values: [['abc', 'x']] }]))));
    await expect(t.run(t.input.parse({ text: 'ok' }))).rejects.toThrow(/timestamp/);
  });
  it('throws on status error and on a missing result', async () => {
    for (const body of [{ status: 'error' }, { status: 'success', data: {} }]) {
      const t = queryLogsTool(cfgWith(mock(async () => new Response(JSON.stringify(body)))));
      await expect(t.run(t.input.parse({ text: 'ok' }))).rejects.toThrow();
    }
  });
});

describe('trace_request', () => {
  it('lists the hops and returns lines for one request ID', async () => {
    const f = mock(async () =>
      reply([
        { stream: { host: 'media-dash-237', unit: 'pete-bot.service' }, values: [[ns(NOW - 3000), '{"request_id":"abcd1234ef"} start']] },
        { stream: { host: 'media-dash-237', unit: 'lab-agent.service' }, values: [[ns(NOW - 2000), '{"request_id":"abcd1234ef"} ask']] },
      ]),
    );
    const t = traceRequestTool(cfgWith(f));
    const res = (await t.run(t.input.parse({ request_id: 'abcd1234ef' }))) as { data: { hops: string[]; lines: { unit: string }[] } };
    expect(urlOf(f).searchParams.get('query')).toBe('{job=~".+"} |= "abcd1234ef"');
    expect(res.data.hops).toEqual(['media-dash-237/pete-bot.service', 'media-dash-237/lab-agent.service']);
    expect(res.data.lines.map((l) => l.unit)).toEqual(['pete-bot.service', 'lab-agent.service']);
  });
  it('refuses a request ID with LogQL in it', () => {
    const t = traceRequestTool(cfgWith(mock()));
    expect(() => t.input.parse({ request_id: 'abcd1234"} |= "x' })).toThrow();
  });
});

describe('count_logs', () => {
  it('builds a grouped count itself, sorts largest first and states the total', async () => {
    const f = mock(async () =>
      reply([
        { metric: { host: 'a', level: 'warning' }, value: [NOW / 1000, '5'] },
        { metric: { host: 'b', level: 'err' }, value: [NOW / 1000, '40'] },
      ]),
    );
    const t = countLogsTool(cfgWith(f));
    const res = (await t.run(t.input.parse({ level: 'warning', unit: 'pete-bot.service' }))) as { source: string; data: { groups: { host: string; lines: number }[] } };
    expect(urlOf(f).searchParams.get('query')).toBe('sum by (host, level) (count_over_time({job=~".+", unit="pete-bot.service", level="warning"}[24h]))');
    expect(res.data.groups.map((g) => g.host)).toEqual(['b', 'a']);
    expect(res.source).toContain('45 line(s) in all');
  });
  it('refuses LogQL in a filter, an unknown grouping and a window over 24 hours', () => {
    const t = countLogsTool(cfgWith(mock(async () => reply([]))));
    for (const bad of [{ host: 'a"}' }, { group_by: ['text'] }, { since_hours: 25 }, { group_by: [] }, { text: 'password' }]) expect(() => t.input.parse(bad)).toThrow();
  });
  it('throws when Loki fails, so a failed read is never an empty count', async () => {
    const t = countLogsTool(cfgWith(mock(async () => new Response('x', { status: 500 }))));
    await expect(t.run(t.input.parse({}))).rejects.toThrow('HTTP 500');
  });
});

describe('count_logs limits and failures', () => {
  it('caps rows at 30, fills a missing label with ?, and uses the given window', async () => {
    const many = Array.from({ length: 40 }, (_, k) => ({ metric: { host: `h${k}` }, value: [NOW / 1000, String(k + 1)] }));
    const f = mock(async () => reply([...many, { metric: {}, value: [NOW / 1000, '1'] }]));
    const t = countLogsTool(cfgWith(f));
    const res = (await t.run(t.input.parse({ since_hours: 6, group_by: ['host'] }))) as { source: string; data: { groups: { host: string }[] } };
    expect(res.data.groups.length).toBe(30);
    expect(urlOf(f).searchParams.get('query')).toContain('[6h]');
    expect(res.source).toContain('41 group(s)');
    expect(res.source).toContain('30 shown');
  });
  it('throws on a non-JSON body, a non-success body and a count that is not a number', async () => {
    const run = (r: Response) => {
      const t = countLogsTool(cfgWith(mock(async () => r)));
      return t.run(t.input.parse({}));
    };
    await expect(run(new Response('<html>', { status: 200 }))).rejects.toThrow('not JSON');
    await expect(run(new Response(JSON.stringify({ status: 'error' }), { status: 200 }))).rejects.toThrow('success');
    await expect(run(reply([{ metric: { host: 'a' }, value: [1, 'NaN-ish'] }]))).rejects.toThrow('not a number');
  });
});

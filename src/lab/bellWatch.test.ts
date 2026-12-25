import { describe, expect, test } from 'bun:test';
import { bellUrlFrom, runBellWatch } from './bellWatch.js';

const hdr = (id: string, to: string, kind = 'ask') => `BUS id=${id} from=bella to=${to} kind=${kind} item=PET-1 re=- wait=reply\nbody text`;
function setup(texts: Array<[string, string]>, outcome = 'rung') {
  const calls: Array<{ url: string; body: string; auth: string | null }> = [];
  const f = (async (url: string, init?: RequestInit) => {
    if (String(url).includes('/v1/journal')) {
      const entries = texts.map(([id, text], i) => ({ id: `e${i}`, at: '2026-12-25T04:00:00Z', text, tags: ['bus'] }));
      return new Response(JSON.stringify({ entries, examined: entries.length, tag: 'bus', more: false }));
    }
    calls.push({ url: String(url), body: String(init?.body), auth: new Headers(init?.headers).get('authorization') });
    return new Response(JSON.stringify({ outcome }));
  }) as unknown as typeof fetch;
  return { calls, cfg: { hippocampus: { baseUrl: 'http://h', token: 't', fetch: f }, notifyUrl: 'http://r/v1/notify', notifyToken: 'tok', fetch: f } };
}

describe('bell watch', () => {
  test('rings only entries for chats, never acks, and sends no journal text', async () => {
    const { calls, cfg } = setup([
      ['b-1', hdr('b-1', 'chat-0022')],
      ['b-2', hdr('b-2', 'bella')],
      ['b-3', hdr('b-3', 'chat-0007', 'ack')],
    ]);
    const o = await runBellWatch(cfg, new Set());
    expect(o.line).toBe('read 3 bus entries, 1 for chats, 1 rung, 0 already rung, 0 with no registered PR');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://r/v1/bell');
    expect(calls[0]!.body).toBe('{"chat":"0022","id":"b-1"}');
    expect(calls[0]!.auth).toBe('Bearer tok');
  });
  test('a second run in the same process skips a rung id', async () => {
    const { calls, cfg } = setup([['b-1', hdr('b-1', 'chat-0022')]]);
    const done = new Set<string>();
    await runBellWatch(cfg, done);
    await runBellWatch(cfg, done);
    expect(calls).toHaveLength(1);
  });
  test('no registered PR is tried again', async () => {
    const { calls, cfg } = setup([['b-1', hdr('b-1', 'chat-0022')]], 'no-pr');
    const done = new Set<string>();
    await runBellWatch(cfg, done);
    await runBellWatch(cfg, done);
    expect(calls).toHaveLength(2);
  });
  test('a failed ring throws', async () => {
    const f = (async (url: string) =>
      String(url).includes('/v1/journal')
        ? new Response(JSON.stringify({ entries: [{ id: 'e', at: '2026-12-25T04:00:00Z', text: hdr('b-1', 'chat-0022'), tags: ['bus'] }], tag: 'bus' }))
        : new Response('no', { status: 502 })) as unknown as typeof fetch;
    await expect(runBellWatch({ hippocampus: { baseUrl: 'http://h', token: 't', fetch: f }, notifyUrl: 'http://r/v1/notify', notifyToken: 't', fetch: f }, new Set())).rejects.toThrow('HTTP 502');
  });
  test('the URL must end in /v1/notify', () => {
    expect(() => bellUrlFrom('http://r/other')).toThrow();
  });
});

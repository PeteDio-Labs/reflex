import { describe, expect, it, mock, test } from 'bun:test';
import { withRequestId } from '../utils/requestId.js';
import { afterRender, GatewayAnswered, GatewayUnreachable, gatewayAsk, gatewayChat, gatewayFromEnv, gatewayLater } from './llmGateway.js';

const S = { url: 'http://127.0.0.1:3100', token: 't'.repeat(40) };
const reply = (b: unknown, status = 200) => new Response(typeof b === 'string' ? b : JSON.stringify(b), { status });

describe('gatewayFromEnv', () => {
  it('is off unless both the URL and the token are set', () => {
    expect(gatewayFromEnv(undefined, undefined)).toBeNull();
    expect(gatewayFromEnv('http://x:3100', '')).toBeNull();
    expect(gatewayFromEnv('nope', 'tok')).toBeNull();
    expect(gatewayFromEnv('http://x:3100/', ' tok ')).toEqual({ url: 'http://x:3100', token: 'tok' });
  });
});

describe('job classes (PET-1074)', () => {
  it('reads the switch: names, all, or nothing', () => {
    expect(gatewayFromEnv('http://x:3100', 't')?.jobs).toBeUndefined();
    expect(gatewayFromEnv('http://x:3100', 't', ' kuma-triage , lab-agent ')?.jobs).toEqual(new Set(['kuma-triage', 'lab-agent']));
    expect(gatewayFromEnv('http://x:3100', 't', 'all')?.jobs).toBe('all');
  });
  const sent = async (jobs: string | undefined, caller: string) => {
    const f = mock(async () => reply({ ok: true, text: 'hi', toolCalls: [], tokensIn: 1, tokensOut: 1 }));
    await gatewayChat(gatewayFromEnv('http://x:3100', 't', jobs)!, { caller, job: 'cortex/fast', idempotent: true, messages: [] }, 1000, undefined, f as unknown as typeof fetch);
    return JSON.parse(String(((f.mock.calls[0] as unknown as [string, RequestInit])[1]).body)) as Record<string, unknown>;
  };
  it('sends the class only for a caller the switch names', async () => {
    expect(await sent('kuma-triage', 'kuma-triage')).toMatchObject({ job: 'cortex/fast', idempotent: true });
    const off = await sent('kuma-triage', 'lab-agent');
    expect(off.job).toBeUndefined();
    expect(off.idempotent).toBeUndefined();
    expect((await sent(undefined, 'kuma-triage')).job).toBeUndefined();
    expect((await sent('all', 'lab-agent')).job).toBe('cortex/fast');
  });
  it('retries once without the job fields when an older gateway refuses them', async () => {
    const f = mock(async (_u: unknown, init: RequestInit) => (JSON.parse(String(init.body)).job ? reply({ error: 'unknown field: job' }, 400) : reply({ ok: true, text: 'hi', toolCalls: [], tokensIn: 1, tokensOut: 1 })));
    const r = await gatewayChat(gatewayFromEnv('http://x:3100', 't', 'all')!, { caller: 'c', job: 'cortex/fast', idempotent: true, messages: [] }, 1000, undefined, f as unknown as typeof fetch);
    expect(r.message.content).toBe('hi');
    expect(f.mock.calls).toHaveLength(2);
    const g = mock(async () => reply({ error: 'unknown field: lane' }, 400));
    await expect(gatewayChat(gatewayFromEnv('http://x:3100', 't', 'all')!, { caller: 'c', job: 'cortex/fast', messages: [] }, 1000, undefined, g as unknown as typeof fetch)).rejects.toThrow('HTTP 400');
    expect(g.mock.calls).toHaveLength(1);
  });
  it('applies the same switch to /v1/ask', async () => {
    const f = mock(async () => reply({ ok: true, text: 'x' }));
    await gatewayAsk(gatewayFromEnv('http://x:3100', 't', 'log-digest')!, { caller: 'log-digest', provider: 'ollama', prompt: 'p', job: 'cortex/think' }, 1000, f as unknown as typeof fetch);
    expect(JSON.parse(String(((f.mock.calls[0] as unknown as [string, RequestInit])[1]).body)).job).toBe('cortex/think');
  });
});

describe('gatewayChat', () => {
  it('posts to /v1/chat with the bearer and a request id, and maps the reply to Ollama shape', async () => {
    const f = mock(async () => reply({ ok: true, text: 'hi', toolCalls: [{ function: { name: 'a', arguments: {} } }], doneReason: 'stop', tokensIn: 7, tokensOut: 3 }));
    const r = await gatewayChat(S, { caller: 'lab-agent', messages: [{ role: 'user', content: 'q' }] }, 1000, undefined, f as unknown as typeof fetch);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:3100/v1/chat');
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${S.token}`);
    expect(JSON.parse(String(init.body)).requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(r).toEqual({ message: { content: 'hi', tool_calls: [{ function: { name: 'a', arguments: {} } }] }, done_reason: 'stop', prompt_eval_count: 7, eval_count: 3 });
  });
  it('forwards the scoped request id as the header and keeps a unique audit requestId per call', async () => {
    const f = mock(async () => reply({ ok: true, text: 'hi', toolCalls: [], doneReason: 'stop', tokensIn: 1, tokensOut: 1 }));
    await withRequestId('scoped-req-1', () => gatewayChat(S, { caller: 'c', messages: [] }, 1000, undefined, f as unknown as typeof fetch));
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>)['X-Request-ID']).toBe('scoped-req-1');
    // The audit id is a per-call key (the gateway hashes caller + requestId), so it stays unique.
    expect(JSON.parse(String(init.body)).requestId).toMatch(/^[0-9a-f-]{36}$/);
  });
  it('makes a header id when no request is in scope', async () => {
    const f = mock(async () => reply({ ok: true, text: 'hi', toolCalls: [], doneReason: 'stop', tokensIn: 1, tokensOut: 1 }));
    await gatewayChat(S, { caller: 'c', messages: [] }, 1000, undefined, f as unknown as typeof fetch);
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>)['X-Request-ID']).toMatch(/^[0-9a-f]{16}$/);
  });
  it('raises GatewayUnreachable when the connection fails', async () => {
    const f = (async () => { throw Object.assign(new Error('Unable to connect'), { code: 'ConnectionRefused' }); }) as unknown as typeof fetch;
    await expect(gatewayChat(S, { caller: 'c', messages: [] }, 1000, undefined, f)).rejects.toBeInstanceOf(GatewayUnreachable);
  });
  it.each(['ECONNRESET', 'UND_ERR_SOCKET', 'ConnectionClosed'])('does not fall back on %s, which can follow an accepted request', async (code) => {
    const f = (async () => { throw Object.assign(new Error('socket closed'), { code }); }) as unknown as typeof fetch;
    const err = await gatewayChat(S, { caller: 'c', messages: [] }, 1000, undefined, f).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(GatewayUnreachable);
  });
  it('raises a plain error, not GatewayUnreachable, when the gateway answers with an error', async () => {
    const f = (async () => reply({ error: 'unauthorized' }, 401)) as unknown as typeof fetch;
    const err = await gatewayChat(S, { caller: 'c', messages: [] }, 1000, undefined, f).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(GatewayUnreachable);
    expect(String(err.message)).toContain('401');
    expect(String(err.message)).not.toContain(S.token);
  });
  it('treats a response timeout as an ordinary failure, so the caller does not run the call twice', async () => {
    const f = (async () => { throw new DOMException('timed out', 'TimeoutError'); }) as unknown as typeof fetch;
    const err = await gatewayChat(S, { caller: 'c', messages: [] }, 50, undefined, f).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(GatewayUnreachable);
    expect(String(err.message)).toContain('no answer');
  });
});

describe('afterRender', () => {
  const deferred = () => new GatewayAnswered('503', 503, 'error', 'deferred: the lab is rendering');
  test('runs a turned-away job again until the render ends', async () => {
    let calls = 0;
    const waits: number[] = [];
    const got = await afterRender(async () => { if (++calls < 3) throw deferred(); return 'done'; }, async (ms) => void waits.push(ms));
    expect([got, calls, waits.length]).toEqual(['done', 3, 2]);
  });
  test('passes any other failure straight on', async () => {
    let calls = 0;
    await expect(afterRender(async () => { calls++; throw new GatewayAnswered('502', 502, 'error', 'x'); }, async () => {})).rejects.toThrow('502');
    expect(calls).toBe(1);
  });
});

describe('jobs for later', () => {
  test('returns the id from a 202, and throws on anything else', async () => {
    let body = '';
    const ok = (async (_u: string, init: RequestInit) => { body = String(init.body); return Response.json({ id: 'abc' }, { status: 202 }); }) as unknown as typeof fetch;
    expect(await gatewayLater({ url: 'http://g', token: 't' }, { caller: 'c', provider: 'ollama', prompt: 'p' }, ok)).toBe('abc');
    expect(JSON.parse(body).later).toBe(true);
    const full = (async () => Response.json({ error: 'the queue is full' }, { status: 429 })) as unknown as typeof fetch;
    await expect(gatewayLater({ url: 'http://g', token: 't' }, { caller: 'c', provider: 'ollama', prompt: 'p' }, full)).rejects.toThrow('429');
  });
});

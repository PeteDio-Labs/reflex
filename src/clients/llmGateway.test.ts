import { describe, expect, it, mock } from 'bun:test';
import { withRequestId } from '../utils/requestId.js';
import { GatewayUnreachable, gatewayChat, gatewayFromEnv } from './llmGateway.js';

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
  it('sends the scoped request id as x-trace-id, so Thalamus records one ID from the voice job to the answer', async () => {
    const f = mock(async () => reply({ ok: true, text: 'hi', toolCalls: [], doneReason: 'stop', tokensIn: 1, tokensOut: 1 }));
    await withRequestId('voice-job-9', () => gatewayChat(S, { caller: 'c', messages: [] }, 1000, undefined, f as unknown as typeof fetch));
    await gatewayChat(S, { caller: 'c', messages: [] }, 1000, undefined, f as unknown as typeof fetch);
    await withRequestId('-bad-leading-dash', () => gatewayChat(S, { caller: 'c', messages: [] }, 1000, undefined, f as unknown as typeof fetch));
    const h = (i: number) => ((f.mock.calls[i] as unknown as [string, RequestInit])[1].headers as Record<string, string>)['x-trace-id'];
    expect(h(0)).toBe('voice-job-9');
    expect(h(1)).toBeUndefined();
    expect(h(2)).toBeUndefined();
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

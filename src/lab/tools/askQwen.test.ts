import { describe, expect, it } from 'bun:test';
import { inputJsonSchema } from 'petedio-mcp-kit';
import { askQwenTool, MAX_BENCH_PROMPT_CHARS, MAX_IN_FLIGHT, MAX_PROMPT_CHARS, RATE_MAX, BOOST_RATE_MAX, BOOST_UNTIL, BOOST_LANE } from './askQwen.js';

const gw = { url: 'http://127.0.0.1:3100', token: 'tok' };
const ok = (text = 'hi') => async () => new Response(JSON.stringify({ text }), { status: 200 });

describe('ask_qwen', () => {
  it('asks the gateway as ollama with the caller and bearer, and returns the text', async () => {
    let seen: { url: string; init?: RequestInit } | undefined;
    const t = askQwenTool(gw, { now: () => BOOST_UNTIL, fetch: (async (url: string, init?: RequestInit) => ((seen = { url, init }), new Response(JSON.stringify({ text: ' draft ' })))) as unknown as typeof fetch });
    const out = await t.run({ prompt: 'p', system: 's' });
    expect(seen!.url).toBe('http://127.0.0.1:3100/v1/ask');
    expect((seen!.init!.headers as Record<string, string>).authorization).toBe('Bearer tok');
    const body = JSON.parse(String(seen!.init!.body));
    expect(body).toMatchObject({ caller: 'mcp-ask-qwen', provider: 'ollama', prompt: 'p', system: 's', priority: 8 });
    expect((out.data as { text: string }).text).toBe('draft');
    expect(out.source).toContain('1 of 60');
  });

  it('refuses a prompt over the normal cap unless a lane is pinned, and passes lane and numCtx through', async () => {
    let body: Record<string, unknown> = {};
    const t = askQwenTool(gw, { fetch: (async (_u: string, init?: RequestInit) => ((body = JSON.parse(String(init!.body))), new Response(JSON.stringify({ text: 'ok' })))) as unknown as typeof fetch });
    const long = 'x'.repeat(MAX_PROMPT_CHARS + 1);
    await expect(t.run({ prompt: long })).rejects.toThrow('pin a lane');
    await t.run({ prompt: long, lane: '3060ti', numCtx: 8192 });
    expect(body).toMatchObject({ lane: '3060ti', numCtx: 8192 });
  });

  it('passes a job class and a JSON schema to the gateway, even with the caller switch off', async () => {
    let body: Record<string, unknown> = {};
    const t = askQwenTool(gw, { fetch: (async (_u: string, init?: RequestInit) => ((body = JSON.parse(String(init!.body))), new Response(JSON.stringify({ text: '{}' })))) as unknown as typeof fetch });
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } } };
    await t.run({ prompt: 'p', job: 'cortex/fast', jsonSchema: JSON.stringify(schema) });
    expect(body).toMatchObject({ job: 'cortex/fast', jsonSchema: schema });
    expect(t.input.safeParse({ prompt: 'p', job: 'cortex/code' }).success).toBe(false);
    await expect(t.run({ prompt: 'p', jsonSchema: '[1]' })).rejects.toThrow('JSON object');
    expect((inputJsonSchema(t.input) as { properties: Record<string, { type: string }> }).properties.jsonSchema!.type).toBe('string');
    await t.run({ prompt: 'x'.repeat(7_000), job: 'cortex/fast' });
    expect(body.numCtx).toBe(8192);
  });

  it('has an input the MCP kit can turn into a JSON Schema (a refine here crashed lab-agent at startup)', () => {
    const t = askQwenTool(gw);
    const schema = inputJsonSchema(t.input) as { required: string[]; properties: Record<string, unknown> };
    expect(schema.required).toEqual(['prompt']);
    expect(Object.keys(schema.properties)).toEqual(['prompt', 'system', 'maxTokens', 'lane', 'numCtx', 'job', 'jsonSchema', 'later', 'now']);
  });

  it('refuses a prompt over the cap and unknown keys', () => {
    const t = askQwenTool(gw, { fetch: ok() as unknown as typeof fetch });
    expect(t.input.safeParse({ prompt: 'x'.repeat(MAX_BENCH_PROMPT_CHARS + 1) }).success).toBe(false);
    expect(t.input.safeParse({ prompt: 'x', numCtx: 100 }).success).toBe(false);
    expect(t.input.safeParse({ prompt: 'x', provider: 'opus' }).success).toBe(false);
    expect(t.input.safeParse({ prompt: 'x', maxTokens: 5000 }).success).toBe(false);
    expect(t.input.safeParse({ prompt: '   \n' }).success).toBe(false);
    expect(t.readOnly).toBe(false);
  });

  it('stops at the hourly limit, says when to retry, and frees up after the window', async () => {
    let clock = BOOST_UNTIL + 1;
    const t = askQwenTool(gw, { now: () => clock, fetch: ok() as unknown as typeof fetch });
    for (let i = 0; i < RATE_MAX; i++) await t.run({ prompt: 'p' });
    await expect(t.run({ prompt: 'p' })).rejects.toThrow('limit of 60 calls an hour; try again in about 60 minutes');
    clock += 60 * 60 * 1000 + 1;
    await expect(t.run({ prompt: 'p' })).resolves.toBeDefined();
  });

  it('raises the limit and keeps unnamed calls off the laptop until the boost ends', async () => {
    let clock = BOOST_UNTIL - 30 * 60 * 1000;
    const lanes: unknown[] = [];
    const t = askQwenTool(gw, { now: () => clock, fetch: (async (_u: string, init?: RequestInit) => (lanes.push(JSON.parse(String(init!.body)).lane), new Response(JSON.stringify({ text: 'a' })))) as unknown as typeof fetch });
    for (let i = 0; i < BOOST_RATE_MAX - 1; i++) await t.run({ prompt: 'p' });
    await t.run({ prompt: 'p', lane: 'laptop' });
    await expect(t.run({ prompt: 'p' })).rejects.toThrow('limit of 300 calls an hour');
    expect(lanes[0]).toBe(BOOST_LANE);
    expect(lanes.at(-1)).toBe('laptop');
    // After the boost the old limit is back at once, and the lane is left to the gateway.
    clock = BOOST_UNTIL;
    await expect(t.run({ prompt: 'p' })).rejects.toThrow('limit of 60 calls an hour; try again in about 30 minutes');
    clock += 31 * 60 * 1000;
    await t.run({ prompt: 'p' });
    expect(lanes.at(-1)).toBeUndefined();
  });

  it('allows MAX_IN_FLIGHT calls at a time', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = askQwenTool(gw, { fetch: (async () => (await gate, new Response(JSON.stringify({ text: 'a' })))) as unknown as typeof fetch });
    const running = Array.from({ length: MAX_IN_FLIGHT }, () => t.run({ prompt: 'p' }));
    await expect(t.run({ prompt: 'q' })).rejects.toThrow(`already has ${MAX_IN_FLIGHT} calls in flight`);
    release();
    await Promise.all(running);
    await expect(t.run({ prompt: 'r' })).resolves.toBeDefined();
  });

  it('fails loudly on a gateway error and on empty text', async () => {
    const bad = askQwenTool(gw, { fetch: (async () => new Response('{"echo":"SECRET-PROMPT","record":{"result":"error","error":"timeout"}}', { status: 502 })) as unknown as typeof fetch });
    const err = await bad.run({ prompt: 'p' }).catch((e: Error) => e);
    expect((err as Error).message).toContain('HTTP 502, result error, timeout');
    expect((err as Error).message).not.toContain('SECRET-PROMPT');
    const empty = askQwenTool(gw, { fetch: ok('  ') as unknown as typeof fetch });
    await expect(empty.run({ prompt: 'p' })).rejects.toThrow('no text');
  });
});

describe('ask_qwen later', () => {
  it('passes now to the gateway, and refuses it with later', async () => {
    let sent: { now?: boolean } = {};
    const f = (async (_u: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return Response.json({ text: 'ok', record: {} });
    }) as unknown as typeof fetch;
    await askQwenTool(gw, { fetch: f }).run({ prompt: 'p', now: true });
    expect(sent.now).toBe(true);
    await expect(askQwenTool(gw, { fetch: f }).run({ prompt: 'p', now: true, later: true })).rejects.toThrow('not both');

    // With no card to lend, the prompt is queued, and the queued job does not ask for now.
    const turned = (async (_u: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (!body.later) return Response.json({ record: { result: 'error', error: 'deferred: the lab is rendering' } }, { status: 503 });
      sent = body;
      return Response.json({ id: 'job-2' }, { status: 202 });
    }) as unknown as typeof fetch;
    expect((await askQwenTool(gw, { fetch: turned }).run({ prompt: 'p', now: true })).data).toEqual({ queued: true, id: 'job-2' });
    expect(sent.now).toBeUndefined();
  });

  it('queues a prompt the gateway turned away for a render', async () => {
    const f = (async (_u: string, init: RequestInit) => (JSON.parse(String(init.body)).later
      ? Response.json({ id: 'job-1' }, { status: 202 })
      : Response.json({ record: { result: 'error', error: 'deferred: the lab is rendering' } }, { status: 503 }))) as unknown as typeof fetch;
    const got = await askQwenTool(gw, { fetch: f }).run({ prompt: 'p' });
    expect(got.data).toEqual({ queued: true, id: 'job-1' });
  });
});

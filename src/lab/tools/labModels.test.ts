import { describe, expect, it } from 'bun:test';
import { inputJsonSchema } from '../../mcp-kit/tool.js';
import { cortexStatusTool, doorFromEnv, embedTool, MAX_AUDIO_B64_CHARS, RATE_MAX, transcribeTool } from './labModels.js';

const gw = { url: 'http://gw', token: 'tok' };
const door = { url: 'http://gw', token: 'door' };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });
const f = (fn: (url: string, init?: RequestInit) => Response) => ((async (url: string, init?: RequestInit) => fn(url, init)) as unknown as typeof fetch);

describe('cortex_status', () => {
  it('reads the pool with the gateway bearer and counts the lanes', async () => {
    let seen: { url: string; init?: RequestInit } | undefined;
    const t = cortexStatusTool(gw, { fetch: f((url, init) => ((seen = { url, init }), json({ mode: 'normal', lanes: [{ id: 'a' }, { id: 'b' }] }))) });
    const out = await t.run({});
    expect(seen!.url).toBe('http://gw/v1/cortex');
    expect((seen!.init!.headers as Record<string, string>).authorization).toBe('Bearer tok');
    expect(out.source).toContain('2 lanes');
  });
  it('fails on a missing pool, a refusal and a body with no lanes', async () => {
    await expect(cortexStatusTool(gw, { fetch: f(() => json({}, 404)) }).run({})).rejects.toThrow('no Cortex pool');
    await expect(cortexStatusTool(gw, { fetch: f(() => json({}, 401)) }).run({})).rejects.toThrow('401');
    await expect(cortexStatusTool(gw, { fetch: f(() => json({ mode: 'normal' })) }).run({})).rejects.toThrow('no lanes');
  });
});

describe('embed', () => {
  it('returns sizes and pairwise cosine, not the vectors', async () => {
    let body: unknown;
    const t = embedTool(door, { fetch: f((_u, init) => ((body = JSON.parse(String(init!.body))), json({ data: [{ embedding: [1, 0] }, { embedding: [1, 0] }, { embedding: [0, 1] }] }))) });
    const out = await t.run({ inputs: ['a', 'b', 'c'] });
    expect(body).toMatchObject({ input: ['a', 'b', 'c'] });
    const d = out.data as { dims: number; similarity: Array<{ a: number; b: number; cosine: number }> };
    expect(d.dims).toBe(2);
    expect(d.similarity).toEqual([{ a: 0, b: 1, cosine: 1 }, { a: 0, b: 2, cosine: 0 }, { a: 1, b: 2, cosine: 0 }]);
  });
  it('fails when the vector count does not match, and on a refusal', async () => {
    await expect(embedTool(door, { fetch: f(() => json({ data: [{ embedding: [1] }] })) }).run({ inputs: ['a', 'b'] })).rejects.toThrow('1 usable vectors for 2');
    await expect(embedTool(door, { fetch: f(() => json({}, 403)) }).run({ inputs: ['a'] })).rejects.toThrow('door token');
  });
  it('is rate limited per hour', async () => {
    const t = embedTool(door, { now: () => 0, fetch: f(() => json({ data: [{ embedding: [1] }] })) });
    for (let i = 0; i < RATE_MAX; i++) await t.run({ inputs: ['a'] });
    await expect(t.run({ inputs: ['a'] })).rejects.toThrow('limit');
  });
});

describe('transcribe', () => {
  it('posts multipart with the door bearer and returns the text', async () => {
    let seen: { url: string; init?: RequestInit } | undefined;
    const t = transcribeTool(door, { fetch: f((url, init) => ((seen = { url, init }), json({ text: ' hello ' }))) });
    const out = await t.run({ audioBase64: Buffer.from('RIFFxxxxxxxxxxxxxxxx').toString('base64'), filename: 'a.wav', language: 'en' });
    expect(seen!.url).toBe('http://gw/v1/audio/transcriptions');
    expect(seen!.init!.body).toBeInstanceOf(FormData);
    expect((seen!.init!.body as FormData).get('language')).toBe('en');
    expect((out.data as { text: string }).text).toBe('hello');
  });
  it('maps a busy lane and a missing door to a clear error', async () => {
    const a = Buffer.from('RIFFxxxxxxxxxxxxxxxx').toString('base64');
    await expect(transcribeTool(door, { fetch: f(() => json({}, 429)) }).run({ audioBase64: a })).rejects.toThrow('busy');
    await expect(transcribeTool(door, { fetch: f(() => json({}, 404)) }).run({ audioBase64: a })).rejects.toThrow('no Whisper door');
  });
  it('refuses non-base64 and oversize audio', () => {
    const t = transcribeTool(door);
    expect(t.input.safeParse({ audioBase64: 'not base64 !!!!!!!!!' }).success).toBe(false);
    expect(t.input.safeParse({ audioBase64: 'A'.repeat(MAX_AUDIO_B64_CHARS + 1) }).success).toBe(false);
  });
});

describe('shape', () => {
  it('builds JSON Schemas and reads door settings only when both are set', () => {
    for (const t of [cortexStatusTool(gw), embedTool(door), transcribeTool(door)]) expect(inputJsonSchema(t.input)).toBeTruthy();
    expect(doorFromEnv('http://x/', 'tok')).toEqual({ url: 'http://x', token: 'tok' });
    expect(doorFromEnv('http://x', undefined)).toBeNull();
  });
});

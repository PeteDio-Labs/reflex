import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { createBarrierHandler, loadBarrierConfig } from './barrier.js';
import type { LabTool } from './tools/types.js';

const TOKEN = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const env = (grants: unknown, tokens = `muse=${TOKEN}`) => ({ BARRIER_TOKENS: tokens, BARRIER_GRANTS: JSON.stringify(grants) });

const tool = (name: string, extra: Partial<LabTool> = {}): [string, LabTool] => [
  name,
  { name, description: name, input: z.strictObject({}), run: async () => ({ source: 'fake, 1 read', data: { name } }), ...extra },
];
const tools = new Map([tool('list_queue'), tool('search_knowledge'), tool('notify_pedro', { readOnly: false }), tool('query_logs')]);

function door(grants: unknown = { muse: { media: 'read', search: 'off' } }, log: Array<[string, unknown]> = [], now?: () => number) {
  const handler = createBarrierHandler({ config: loadBarrierConfig(env(grants))!, tools, now, log: (m, f) => void log.push([m, f]) });
  return (path: string, init: RequestInit = {}, token: string | null = TOKEN) =>
    handler(new Request(`http://barrier${path}`, { ...init, headers: token ? { authorization: `Bearer ${token}` } : {} }));
}

describe('settings', () => {
  test('off when unset', () => expect(loadBarrierConfig({})).toBeNull());

  test.each([
    ['tokens with no grants', { BARRIER_TOKENS: `muse=${TOKEN}` }],
    ['grants with no tokens', { BARRIER_GRANTS: '{}' }],
    ['grants that are not JSON', { BARRIER_TOKENS: `muse=${TOKEN}`, BARRIER_GRANTS: 'muse' }],
    ['a short token', env({ muse: {} }, 'muse=short')],
    ['a shared token', env({ muse: {}, batsy: {} }, `muse=${TOKEN},batsy=${TOKEN}`)],
    ['a caller with no grant entry', env({})],
    ['a grant with no token', env({ muse: {}, ghost: {} })],
    ['an unknown service', env({ muse: { vault: 'read' } })],
    ['a write level', env({ muse: { media: 'write' } })],
  ])('refuses %s', (_name, e) => {
    expect(() => loadBarrierConfig(e)).toThrow('lab-agent settings are invalid');
  });

  test('a bad entry never echoes the token', () => {
    expect(() => loadBarrierConfig(env({}, TOKEN))).toThrow(/entry 1/);
    try {
      loadBarrierConfig(env({}, TOKEN));
    } catch (err) {
      expect((err as Error).message).not.toContain(TOKEN);
    }
  });
});

describe('door', () => {
  test('refuses no token and a wrong token', async () => {
    const call = door();
    expect((await call('/api/tools', {}, null)).status).toBe(401);
    expect((await call('/api/tools', {}, OTHER)).status).toBe(401);
    expect((await call('/api/tool/list_queue', { method: 'POST' }, OTHER)).status).toBe(401);
  });

  test('lists only granted tools', async () => {
    const body = (await (await door()('/api/tools')).json()) as { tools: Array<{ name: string }> };
    expect(body.tools.map((t) => t.name)).toEqual(['list_queue']);
  });

  test('runs a granted tool', async () => {
    const res = await door()('/api/tool/list_queue', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('fake, 1 read');
  });

  test('refuses an ungranted, unlisted, write or missing tool the same way', async () => {
    const call = door({ muse: { media: 'read' } });
    for (const name of ['search_knowledge', 'query_logs', 'notify_pedro', 'nothing']) {
      expect((await call(`/api/tool/${name}`, { method: 'POST' })).status).toBe(403);
    }
  });

  test('a caller with everything off reaches nothing', async () => {
    const body = (await (await door({ muse: {} })('/api/tools')).json()) as { tools: unknown[] };
    expect(body.tools).toEqual([]);
  });

  test('refuses a large body and bad JSON', async () => {
    const call = door();
    expect((await call('/api/tool/list_queue', { method: 'POST', body: 'x'.repeat(9000) })).status).toBe(413);
    expect((await call('/api/tool/list_queue', { method: 'POST', body: '{' })).status).toBe(400);
  });

  test('limits calls a minute, then allows them again', async () => {
    let t = 1_000_000;
    const call = door(undefined, [], () => t);
    for (let i = 0; i < 30; i++) expect((await call('/api/tools')).status).toBe(200);
    expect((await call('/api/tools')).status).toBe(429);
    t += 61_000;
    expect((await call('/api/tools')).status).toBe(200);
  });

  test('logs the caller and tool, never the token or the input', async () => {
    const log: Array<[string, unknown]> = [];
    await door(undefined, log)('/api/tool/list_queue', { method: 'POST', body: '{"secretword":1}' });
    const text = JSON.stringify(log);
    expect(text).toContain('list_queue');
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('secretword');
  });
});

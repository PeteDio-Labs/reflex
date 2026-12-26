import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { createBarrierHandler, loadBarrierConfig } from './door.js';
import type { LabTool } from '../lab/tools/types.js';

const TOKEN = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const env = (grants: unknown, tokens = `muse=${TOKEN}`) => ({ BARRIER_TOKENS: tokens, BARRIER_GRANTS: JSON.stringify(grants) });

const tool = (name: string, extra: Partial<LabTool> = {}): [string, LabTool] => [
  name,
  { name, description: name, input: z.strictObject({}), run: async () => ({ source: 'fake, 1 read', data: { name } }), ...extra },
];
const tools = new Map([
  tool('list_queue'),
  tool('search_knowledge', { input: z.strictObject({ query: z.string(), source: z.string().optional() }) }),
  tool('get_plane_item', { input: z.strictObject({ keys: z.array(z.string()).max(10) }) }),
  tool('check_vpn', { input: z.object({}) }),
  tool('notify_pedro', { readOnly: false }),
  tool('query_logs'),
  tool('read_messages'),
  tool('send_message', { readOnly: false }),
  tool('request_media', { readOnly: false, input: z.strictObject({ title: z.string().optional(), tmdb_id: z.number().optional(), dry_run: z.boolean().optional() }) }),
]);

function door(grants: unknown = { muse: { media: 'read', search: 'off' } }, log: Array<[string, unknown]> = [], now?: () => number) {
  const handler = createBarrierHandler({ config: loadBarrierConfig(env(grants))!, tools, now, log: (m, f) => void log.push([m, f]) });
  return (path: string, init: RequestInit = {}, token: string | null = TOKEN) =>
    handler(new Request(`http://barrier${path}`, { ...init, headers: token ? { authorization: `Bearer ${token}` } : {} }));
}

describe('settings', () => {
  test('refuses to start with nothing set', () => expect(() => loadBarrierConfig({})).toThrow('barrier settings are invalid'));

  test.each([
    ['tokens with no grants', { BARRIER_TOKENS: `muse=${TOKEN}` }],
    ['grants with no tokens', { BARRIER_GRANTS: '{}' }],
    ['grants that are not JSON', { BARRIER_TOKENS: `muse=${TOKEN}`, BARRIER_GRANTS: 'muse' }],
    ['a short token', env({ muse: {} }, 'muse=short')],
    ['a shared token', env({ muse: {}, batsy: {} }, `muse=${TOKEN},batsy=${TOKEN}`)],
    ['a caller with no grant entry', env({})],
    ['a grant with no token', env({ muse: {}, ghost: {} })],
    ['an unknown service', env({ muse: { vault: 'read' } })],
    ['a write level on a service with no write tool', env({ muse: { plane: 'write' } })],
  ])('refuses %s', (_name, e) => {
    expect(() => loadBarrierConfig(e)).toThrow('barrier settings are invalid');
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
    expect(body.tools.map((t) => t.name)).toEqual(['list_queue', 'check_vpn']);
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

  test('search needs a source, and never reaches Plane or the journal', async () => {
    const search = (grants: unknown, body: unknown) => door(grants)('/api/tool/search_knowledge', { method: 'POST', body: JSON.stringify(body) });
    const only = { muse: { search: 'read' } };
    for (const source of [undefined, 'plane', 'journal', 'digest']) expect((await search(only, { query: 'abc', source })).status).toBe(403);
    expect((await search(only, { query: 'abc', source: 'vault' })).status).toBe(200);
    const both = { muse: { search: 'read', plane: 'read' } };
    expect((await search(both, { query: 'abc', source: 'plane' })).status).toBe(403);
    expect((await search(both, { query: 'abc', source: 'journal' })).status).toBe(403);
  });

  test('counts one call for each Plane key', async () => {
    const call = door({ muse: { plane: 'read' } });
    const ten = { method: 'POST', body: JSON.stringify({ keys: Array.from({ length: 10 }, (_, i) => `PET-${i}`) }) };
    expect((await call('/api/tool/get_plane_item', ten)).status).toBe(200);
    expect((await call('/api/tool/get_plane_item', ten)).status).toBe(200);
    expect((await call('/api/tool/get_plane_item', ten)).status).toBe(200);
    expect((await call('/api/tool/get_plane_item', ten)).status).toBe(429);
  });

  test('input that does not fit is a 400', async () => {
    for (const name of ['list_queue', 'check_vpn']) expect((await door()(`/api/tool/${name}`, { method: 'POST', body: '{"extra":1}' })).status).toBe(400);
    expect((await door()('/api/tool/check_vpn', { method: 'POST', body: '[1]' })).status).toBe(400);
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
    await door({ muse: { plane: 'read' } }, log)('/api/tool/get_plane_item', { method: 'POST', body: '{"keys":["secretword"]}' });
    const text = JSON.stringify(log);
    expect(text).toContain('get_plane_item');
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('secretword');
  });
});

describe('the shared journal space', () => {
  const names = async (grants: unknown) => ((await (await door(grants)('/api/tools')).json()) as { tools: Array<{ name: string }> }).tools.map((t) => t.name);

  test('read lists and reads, and cannot send', async () => {
    expect(await names({ muse: { journal: 'read' } })).toEqual(['read_messages']);
    expect((await door({ muse: { journal: 'read' } })('/api/tool/send_message', { method: 'POST' })).status).toBe(403);
  });

  test('media write adds only request_media, and read does not offer it', async () => {
    expect(await names({ muse: { media: 'write' } })).toEqual(['list_queue', 'check_vpn', 'request_media']);
    expect((await door({ muse: { media: 'read' } })('/api/tool/request_media', { method: 'POST' })).status).toBe(403);
  });

  test('ten live requests a day, while searches and dry runs stay free', async () => {
    let at = 1_000_000;
    const call = door({ muse: { media: 'write' } }, [], () => (at += 61_000));
    const send = (body: unknown) => call('/api/tool/request_media', { method: 'POST', body: JSON.stringify(body) });
    for (let i = 0; i < 10; i++) expect((await send({ tmdb_id: 1 })).status).toBe(200);
    expect((await send({ tmdb_id: 1 })).status).toBe(429);
    expect((await send({ title: 'Dune' })).status).toBe(200);
    expect((await send({ tmdb_id: 1, dry_run: true })).status).toBe(200);
    at += 86_400_000;
    expect((await send({ tmdb_id: 1 })).status).toBe(200);
  });

  test('write adds only the send tool', async () => {
    expect(await names({ muse: { journal: 'write' } })).toEqual(['read_messages', 'send_message']);
    expect((await door({ muse: { journal: 'write' } })('/api/tool/send_message', { method: 'POST' })).status).toBe(200);
  });

  test('off offers neither', async () => expect(await names({ muse: { journal: 'off' } })).toEqual([]));
});

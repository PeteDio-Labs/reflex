import { describe, expect, test } from 'bun:test';
import { BARRIER_SERVICES } from './door.js';
import { buildBarrierTools, messageTools } from './tools.js';

const env = {
  BARRIER_PVE_URL: 'https://pve.test:8006', BARRIER_PVE_TOKEN_ID: 'barrier@pve!audit', BARRIER_PVE_TOKEN_SECRET: 'x', BARRIER_PVE_CA_FILE: '/ca',
  BARRIER_KUMA_URL: 'http://kuma.test', BARRIER_KUMA_SLUG: 'lab', BARRIER_MTRACE_URL: 'http://t.test', BARRIER_MTRACE_TOKEN: 'x',
  BARRIER_SEARCH_URL: 'http://s.test', BARRIER_SEARCH_TOKEN: 'x', BARRIER_PLANE_URL: 'http://p.test', BARRIER_PLANE_WORKSPACE: 'w', BARRIER_PLANE_PROJECTS: 'PET', BARRIER_PLANE_TOKEN: 'x',
  BARRIER_JOURNAL_URL: 'http://j.test', BARRIER_JOURNAL_TOKEN: 'x',
};
const ca = () => '-----BEGIN CERTIFICATE-----';

describe('barrier tools', () => {
  test('every tool a service names exists, so no grant is silently empty', () => {
    const all = buildBarrierTools(env, new Set(['health', 'media', 'search', 'plane', 'journal']), ca);
    for (const names of Object.values(BARRIER_SERVICES)) for (const name of names) expect(all.has(name)).toBe(true);
  });

  test('needs no credential for a service nobody has', () => expect(buildBarrierTools({}, new Set(), ca).size).toBe(0));

  test('refuses a project list it cannot read, and trims spaces', () => {
    expect(() => buildBarrierTools({ ...env, BARRIER_PLANE_PROJECTS: 'PET, fol' }, new Set(['plane']), ca)).toThrow('BARRIER_PLANE_PROJECTS');
    expect(buildBarrierTools({ ...env, BARRIER_PLANE_PROJECTS: 'PET, FOL' }, new Set(['plane']), ca).size).toBe(2);
  });

  test('refuses a granted service with no settings', () => {
    expect(() => buildBarrierTools({}, new Set(['media']), ca)).toThrow('BARRIER_MTRACE_URL');
  });
});

describe('the message tools', () => {
  const seen: Array<{ url: string; init?: RequestInit }> = [];
  const fake = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init });
    return init?.method === 'POST'
      ? Response.json({ id: 'x', at: 'now' }, { status: 201 })
      : Response.json({ entries: [{ id: 'a', at: '1', author: 'claude', tags: ['muse-chat'], text: 'hi' }], examined: 1 });
  }) as unknown as typeof fetch;
  const [read, send] = messageTools({ baseUrl: 'http://journal', token: 't', fetch: fake });

  test('names the writer of each message', async () => {
    const out = (await read!.run({})) as { data: { messages: Array<{ who: string }> } };
    expect(out.data.messages[0]?.who).toBe('claude');
  });

  test('reads only the shared space', async () => {
    await read!.run({});
    expect(seen.at(-1)!.url).toContain('tag=muse-chat');
  });

  test('sends text and no tag of its own', async () => {
    await send!.run({ text: 'hello' });
    expect(JSON.parse(String(seen.at(-1)!.init!.body))).toEqual({ text: 'hello', tags: [] });
  });

  test('the input takes no tags', () => expect(send!.input.safeParse({ text: 'x', tags: ['bus'] }).success).toBe(false));
});

import { describe, expect, test } from 'bun:test';
import { mediaCheck } from './media.js';
import { backupsCheck } from './backups.js';
import { vaultCheck } from './vault.js';
import { siteCheck } from './site.js';
import type { Check, Step } from './types.js';

const fake = (route: (url: URL) => Response) => (async (u: string) => route(new URL(u))) as unknown as typeof fetch;
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
const oks = async (c: Check) => ((await c()) as Step[]).map((s) => s.ok);

describe('media', () => {
  const plex = '== a ==\nLibraries:\n  Movies (movie)\n  TV Shows (show)\n  Someone — A Show [playing]\n';
  const check = (stack: unknown, status: number, text: string) =>
    mediaCheck({ baseUrl: 'http://t:1', token: 't', fetch: fake((u) => (u.pathname === '/health/stack' ? json(stack, status) : json({ ok: true, result: { text } }))) });

  test('passes, and keeps viewers out of what it saw', async () => {
    const r = (await check({ ok: true, examined: ['vpn'], problems: [] }, 200, plex + plex)()) as Step[];
    expect(r.map((s) => s.ok)).toEqual([true, true]);
    expect(JSON.stringify(r)).not.toContain('Someone');
  });

  test('fails on a stack problem and on one server missing', async () => {
    expect(await oks(check({ ok: false, examined: ['vpn'], problems: ['vpn'] }, 503, plex))).toEqual([false, false]);
  });
});

describe('backups', () => {
  const pve = (ctime: number) => ({
    guests: async () => [{ vmid: 100, name: 'a', status: 'running' }, { vmid: 101, name: 'off', status: 'stopped' }] as never,
    get: (async (path: string) => (path.startsWith('/cluster') ? [{ content: 'backup', storage: 's', node: 'n' }] : [{ vmid: 100, ctime }])) as never,
  });
  const now = () => new Date('2026-12-24T00:00:00Z');
  const at = (iso: string) => Date.parse(iso) / 1000;

  test('passes on a fresh copy, fails on an old one', async () => {
    expect(await oks(backupsCheck(pve(at('2026-12-23T00:00:00Z')), [], now))).toEqual([true]);
    expect(await oks(backupsCheck(pve(at('2026-12-01T00:00:00Z')), [], now))).toEqual([false]);
  });

  test('a guest in an unknown state fails, and a namesake copy covers nobody', async () => {
    const two = {
      guests: async () => [{ vmid: 100, name: 'a', status: 'running' }, { vmid: 102, name: 'a', status: 'running' }, { vmid: 223, name: 'vault', status: 'running' }] as never,
      get: pve(at('2026-12-23T00:00:00Z')).get,
    };
    const r = (await backupsCheck(two, [], now)()) as Step[];
    expect(r[0]!.saw).toContain('2 running guests, 1 without one: 102 a');
    const gone = { guests: async () => [{ vmid: 100, name: 'a', status: 'running' }, { vmid: 103, name: 'b', status: 'unknown' }] as never, get: two.get };
    expect(await oks(backupsCheck(gone, [], now))).toEqual([false]);
  });

  test('a check with no guest left to read is not a pass', async () => {
    expect(await oks(backupsCheck(pve(at('2026-12-23T00:00:00Z')), [100], now))).toEqual([false]);
  });
});

describe('vault', () => {
  const check = (sealed: boolean, names: string[]) =>
    vaultCheck({ addr: 'https://v:1', token: 't', caPem: '', fetch: fake(() => json({ sealed, initialized: true }, sealed ? 503 : 200)) }, { list: async () => names });

  test('passes unsealed with names, fails sealed or empty', async () => {
    expect(await oks(check(false, ['a']))).toEqual([true, true]);
    expect(await oks(check(true, []))).toEqual([false, false]);
  });
});

describe('site', () => {
  const site = (broken: string) =>
    siteCheck(fake((u) => {
      if (u.pathname === '/sitemap.xml') return new Response('<loc>https://pdlab.dev/</loc><loc>https://pdlab.dev/a.html</loc><loc>https://pdlab.dev/b.html</loc>');
      return u.pathname === broken ? new Response('gone', { status: 404 }) : new Response('<title>x</title><h1>x</h1>');
    }));

  test('passes, and names a page that does not load', async () => {
    expect(await oks(site('/nothing'))).toEqual([true, true]);
    const r = (await site('/b.html')()) as Step[];
    expect(r[1]).toMatchObject({ ok: false });
    expect(r[1]!.saw).toContain('/b.html 404');
  });
});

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
  const now = () => new Date('2026-12-24T12:00:00Z');
  const kuma = (beats: Record<string, { status: number; time: string }>) => ({
    baseUrl: 'http://k:1',
    slug: 's',
    fetch: fake((u) =>
      u.pathname.includes('heartbeat')
        ? json({ heartbeatList: Object.fromEntries(Object.entries(beats).map(([id, b]) => [id, [b]])) })
        : json({ publicGroupList: [{ monitorList: [{ id: 1, name: 'backups-pve02' }, { id: 2, name: 'backups-pve03' }, { id: 3, name: 'backups-pve01' }] }] }),
    ),
  });
  const fresh = { status: 1, time: '2026-12-24 11:00:00.000' };

  test('passes when every node reported in time', async () => {
    expect(await oks(backupsCheck(kuma({ 1: fresh, 2: fresh, 3: fresh }), now))).toEqual([true]);
  });

  test('fails on a down monitor, an old report and no report', async () => {
    expect(await oks(backupsCheck(kuma({ 1: fresh, 2: { ...fresh, status: 0 }, 3: fresh }), now))).toEqual([false]);
    expect(await oks(backupsCheck(kuma({ 1: fresh, 2: { status: 1, time: '2026-12-22 11:00:00.000' }, 3: fresh }), now))).toEqual([false]);
    expect(await oks(backupsCheck(kuma({ 1: fresh, 2: fresh }), now))).toEqual([false]);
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

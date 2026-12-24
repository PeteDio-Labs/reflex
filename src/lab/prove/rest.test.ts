import { describe, expect, test } from 'bun:test';
import { memoryCheck } from './memory.js';
import { modelsCheck } from './models.js';
import { trackerCheck } from './tracker.js';
import { telemetryCheck } from './telemetry.js';
import { signinCheck } from './signin.js';
import type { Check, Step } from './types.js';

const fake = (route: (url: URL) => Response) => (async (u: string) => route(new URL(u))) as unknown as typeof fetch;
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
const oks = async (c: Check) => ((await c()) as Step[]).map((s) => s.ok);

describe('memory', () => {
  const now = () => new Date('2026-12-24T12:00:00Z');
  const check = (entries: unknown[]) => memoryCheck({ baseUrl: 'http://h:1', token: 't', fetch: fake(() => json({ entries, examined: entries.length })) }, now);

  test('passes on a recent entry, keeps its text out, and fails on an old or empty journal', async () => {
    const r = (await check([{ id: '1', at: '2026-12-24T11:00:00Z', text: 'private words' }])()) as Step[];
    expect(r.map((s) => s.ok)).toEqual([true]);
    expect(JSON.stringify(r)).not.toContain('private words');
    expect(await oks(check([{ id: '1', at: '2026-12-01T00:00:00Z', text: 'x' }]))).toEqual([false]);
    // The check's own receipts do not count as use.
    expect(await oks(check([{ id: '2', at: '2026-12-24T11:59:00Z', text: 'x', tags: ['claude', 'prove'] }]))).toEqual([false]);
    expect(await oks(check([]))).toEqual([false]);
  });
});

describe('models', () => {
  const gateway = { url: 'http://g:1', token: 't', jobs: new Set<string>() } as never;

  test('needs the answer, from the gateway', async () => {
    expect(await oks(modelsCheck(gateway, 4096, fake(() => json({ text: 'ready', tokensOut: 2 }))))).toEqual([true]);
    expect(await oks(modelsCheck(gateway, 4096, fake(() => json({ text: '' }))))).toEqual([false]);
    expect(await oks(modelsCheck(gateway, 4096, fake(() => json({ text: 'not ready' }))))).toEqual([false]);
    expect(await oks(modelsCheck(gateway, 4096, fake(() => json({ error: 'x' }, 500))))).toEqual([false]);
  });
});

describe('tracker', () => {
  const check = (itemStatus: number) =>
    trackerCheck({
      baseUrl: 'http://p:1',
      workspace: 'w',
      identifiers: ['PET'],
      token: 't',
      fetch: fake((u) => {
        if (u.pathname.endsWith('/projects/')) return json({ results: [{ id: 'p1', identifier: 'PET' }] });
        if (u.pathname.endsWith('/states/')) return json({ results: [{ id: 's1', name: 'Done' }] });
        return json({ id: 'w1', name: 'x', state: 's1', project: 'p1' }, itemStatus);
      }),
    });

  test('passes when the item reads back, fails when it does not', async () => {
    expect(await oks(check(200))).toEqual([true]);
    expect(await oks(check(500))).toEqual([false]);
  });
});

describe('telemetry', () => {
  const check = (up: string, lines: [string, string][]) =>
    telemetryCheck(
      { baseUrl: 'http://m:1', fetch: fake(() => json({ status: 'success', data: { result: [{ metric: { job: 'node', instance: 'a' }, value: [0, up] }] } })) },
      { baseUrl: 'http://l:1', fetch: fake(() => json({ status: 'success', data: { result: [{ stream: {}, values: lines }] } })) },
    );

  test('passes with targets up and lines arriving, and names a target that is down', async () => {
    expect(await oks(check('1', [['1766577600000000000', 'x']]))).toEqual([true, true, true]);
    const r = (await check('0', [])()) as Step[];
    expect(r.map((s) => s.ok)).toEqual([false, false, false]);
    expect(r[0]!.saw).toContain('node a');
  });
});

describe('signin', () => {
  const site = (keys: unknown[]) =>
    signinCheck(
      fake((u) => {
        if (u.pathname.startsWith('/api/v3/flows/')) return json({ component: 'ak-stage-identification' });
        return u.pathname.endsWith('/jwks/') ? json({ keys }) : new Response(null, { status: 204 });
      }),
    );

  test('passes, and fails when no key is published', async () => {
    expect(await oks(site([{}]))).toEqual([true, true, true]);
    expect(await oks(site([]))).toEqual([true, true, false]);
  });
});

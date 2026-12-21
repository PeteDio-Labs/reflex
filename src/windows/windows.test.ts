import { describe, it, expect } from 'bun:test';
import { dueWindows, missedWindows } from './schedule.js';
import { WindowRunner } from './runner.js';
import { loadWindowSettings } from './index.js';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// December is EST: 4:30 AM ET is 09:30 UTC.
const at = (iso: string): Date => new Date(iso);
const none = new Set<string>();

describe('dueWindows', () => {
  it('is due at the slot minute and for 10 minutes after', () => {
    expect(dueWindows(at('2026-12-19T09:30:00Z'), none).map((w) => w.slot)).toEqual(['apps']);
    expect(dueWindows(at('2026-12-19T09:40:00Z'), none).map((w) => w.slot)).toEqual(['apps']);
    expect(dueWindows(at('2026-12-19T09:41:00Z'), none)).toEqual([]);
    expect(dueWindows(at('2026-12-19T09:29:00Z'), none)).toEqual([]);
  });
  it('knows platform at 5:00 and plex on Monday', () => {
    expect(dueWindows(at('2026-12-19T10:00:30Z'), none).map((w) => w.slot)).toEqual(['platform']);
    expect(dueWindows(at('2026-12-21T09:31:00Z'), none).map((w) => w.slot)).toEqual(['plex']);
  });
  it('follows summer time, so the slot is 08:30 UTC', () => {
    expect(dueWindows(at('2026-07-11T08:30:00Z'), none).map((w) => w.slot)).toEqual(['apps']);
    expect(dueWindows(at('2026-07-11T09:30:00Z'), none)).toEqual([]);
  });
  it('is quiet on other days and once fired', () => {
    expect(dueWindows(at('2026-12-18T09:30:00Z'), none)).toEqual([]);
    expect(dueWindows(at('2026-12-19T09:30:00Z'), new Set(['2026-12-19:apps']))).toEqual([]);
  });
  it('reports a slot whose grace ended with no dispatch', () => {
    expect(missedWindows(at('2026-12-19T09:45:00Z'), none).map((w) => w.slot)).toEqual(['apps']);
    expect(missedWindows(at('2026-12-19T09:45:00Z'), new Set(['2026-12-19:apps']))).toEqual([]);
    expect(missedWindows(at('2026-12-19T09:35:00Z'), none)).toEqual([]);
  });
});

const settings = { token: 't', repo: 'PeteDio-Labs/petedio-iac', workflow: 'lab-window.yml', statePath: '' };
const log = { info: () => {}, error: () => {} };

function runner(now: string, status: number, calls: Array<{ url: string; body: string; auth: string }>, told: string[]) {
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: String(init.body), auth: (init.headers as Record<string, string>).Authorization! });
    return new Response('', { status });
  }) as unknown as typeof fetch;
  return new WindowRunner({ settings, fetchImpl, log, notify: async (t) => void told.push(t), now: () => at(now) });
}

describe('WindowRunner', () => {
  it('dispatches the slot to the workflow on main, once', async () => {
    const calls: Array<{ url: string; body: string; auth: string }> = [];
    const r = runner('2026-12-19T09:30:10Z', 204, calls, []);
    await r.tick();
    await r.tick();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.github.com/repos/PeteDio-Labs/petedio-iac/actions/workflows/lab-window.yml/dispatches');
    expect(JSON.parse(calls[0]!.body)).toEqual({ ref: 'main', inputs: { slot: 'apps' } });
    expect(calls[0]!.auth).toBe('Bearer t');
  });
  it('retries a failed dispatch on the next tick', async () => {
    const calls: Array<{ url: string; body: string; auth: string }> = [];
    const r = runner('2026-12-19T09:31:00Z', 500, calls, []);
    await r.tick();
    await r.tick();
    expect(calls).toHaveLength(2);
  });
  it('tells the owner once when the grace ends with no dispatch', async () => {
    const calls: Array<{ url: string; body: string; auth: string }> = [];
    const told: string[] = [];
    const r = runner('2026-12-19T09:45:00Z', 500, calls, told);
    await r.tick();
    await r.tick();
    expect(calls).toHaveLength(0);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain('apps');
  });
  it('does nothing outside a slot', async () => {
    const calls: Array<{ url: string; body: string; auth: string }> = [];
    await runner('2026-12-19T12:00:00Z', 204, calls, []).tick();
    expect(calls).toHaveLength(0);
  });
});

describe('loadWindowSettings', () => {
  it('is off with WINDOWS_DISPATCH=off, and with no token', () => {
    expect(loadWindowSettings({ GITHUB_KEYS_TOKEN: 'x', WINDOWS_DISPATCH: 'off' }).state).toBe('off');
    expect(loadWindowSettings({}).state).toBe('off');
  });
  it('runs when a token is present and reuses the keys token', () => {
    const s = loadWindowSettings({ GITHUB_KEYS_TOKEN: 'k', WINDOWS_STATE_PATH: '/x/w.json' });
    expect(s.state === 'ready' && s.settings.token).toBe('k');
    const w = loadWindowSettings({ GITHUB_KEYS_TOKEN: 'k', WINDOWS_TOKEN: 'w', WINDOWS_STATE_PATH: '/x/w.json' });
    expect(w.state === 'ready' && w.settings.token).toBe('w');
  });
  it('refuses a repository or workflow that is not a plain name', () => {
    expect(loadWindowSettings({ WINDOWS_TOKEN: 't', WINDOWS_STATE_PATH: '/x', WINDOWS_REPO: 'a/b/../c' }).state).toBe('misconfigured');
    expect(loadWindowSettings({ WINDOWS_TOKEN: 't', WINDOWS_STATE_PATH: '/x', WINDOWS_WORKFLOW: '../x.yml' }).state).toBe('misconfigured');
  });
  it('refuses to run with no state path, because a restart would repeat a slot', () => {
    expect(loadWindowSettings({ WINDOWS_TOKEN: 't' }).state).toBe('misconfigured');
    expect(loadWindowSettings({ WINDOWS_TOKEN: 't', WINDOWS_STATE_PATH: '  ' }).state).toBe('misconfigured');
  });
  it('treats an empty string as unset, so the defaults apply', () => {
    const s = loadWindowSettings({ WINDOWS_TOKEN: '', GITHUB_KEYS_TOKEN: 'k', WINDOWS_STATE_PATH: '/x', WINDOWS_REPO: '', WINDOWS_WORKFLOW: ' ', WINDOWS_DISPATCH: '' });
    expect(s.state === 'ready' && s.settings.repo).toBe('PeteDio-Labs/petedio-iac');
    expect(s.state === 'ready' && s.settings.token).toBe('k');
  });
});

describe('WindowRunner state and failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'win-'));
  const withState = (statePath: string, now: string, fetchImpl: typeof fetch, notify: (t: string) => Promise<void>) =>
    new WindowRunner({ settings: { ...settings, statePath }, fetchImpl, log, notify, now: () => at(now) });
  const ok = (calls: string[]) => (async (url: string) => { calls.push(url); return new Response('', { status: 204 }); }) as unknown as typeof fetch;

  it('does not repeat a slot or send a false miss after a restart', async () => {
    const p = join(dir, 'a.json');
    const calls: string[] = [];
    await withState(p, '2026-12-19T09:30:10Z', ok(calls), async () => {}).tick();
    expect(existsSync(p)).toBe(true);
    expect(existsSync(`${p}.tmp`)).toBe(false);
    const told: string[] = [];
    const again = withState(p, '2026-12-19T09:35:00Z', ok(calls), async (t) => void told.push(t));
    await again.tick();
    const late = withState(p, '2026-12-19T09:50:00Z', ok(calls), async (t) => void told.push(t));
    await late.tick();
    expect(calls).toHaveLength(1);
    expect(told).toHaveLength(0);
  });
  it('starts with none fired when the state file is cut off', async () => {
    const p = join(dir, 'b.json');
    await Bun.write(p, '{"fired":["2026');
    const calls: string[] = [];
    await withState(p, '2026-12-19T09:31:00Z', ok(calls), async () => {}).tick();
    expect(calls).toHaveLength(1);
  });
  it('tries the miss message again when the DM fails, then once it is sent', async () => {
    const told: string[] = [];
    let fail = true;
    const down = (async () => new Response('', { status: 500 })) as unknown as typeof fetch;
    const r = withState('', '2026-12-19T09:45:00Z', down, async (t) => { if (fail) throw new Error('dm down'); told.push(t); });
    await r.tick();
    expect(told).toHaveLength(0);
    fail = false;
    await r.tick();
    await r.tick();
    expect(told).toHaveLength(1);
    expect(told[0]).toContain('Reflex was down');
  });
  it('counts a dispatch as fired when the answer was lost but GitHub shows its run', async () => {
    const calls: string[] = [];
    const lost = (async (url: string, init?: RequestInit) => {
      calls.push(url);
      if (init?.method === 'POST') throw new Error('timeout');
      return new Response(JSON.stringify({ workflow_runs: [{ display_title: 'lab-window dispatch apps', created_at: '2026-12-19T09:30:12Z' }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const r = withState('', '2026-12-19T09:30:40Z', lost, async () => {});
    await r.tick();
    await r.tick();
    expect(calls.filter((u) => u.endsWith('/dispatches'))).toHaveLength(1);
  });
  it('tries again after a lost answer when GitHub shows no run', async () => {
    const calls: string[] = [];
    const lost = (async (url: string, init?: RequestInit) => {
      calls.push(url);
      if (init?.method === 'POST') throw new Error('timeout');
      return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    const r = withState('', '2026-12-19T09:30:40Z', lost, async () => {});
    await r.tick();
    await r.tick();
    expect(calls.filter((u) => u.endsWith('/dispatches'))).toHaveLength(2);
  });
  it('does not post again after a 502 when the run is there, and waits when the lookup fails', async () => {
    const calls: string[] = [];
    let lookup: Response | Error = new Response('x', { status: 500 });
    const f = (async (url: string, init?: RequestInit) => {
      calls.push(url);
      if (init?.method === 'POST') return new Response('', { status: 502 });
      if (lookup instanceof Error) throw lookup;
      return lookup.clone();
    }) as unknown as typeof fetch;
    const r = withState('', '2026-12-19T09:30:40Z', f, async () => {});
    await r.tick();
    await r.tick();
    expect(calls.filter((u) => u.endsWith('/dispatches'))).toHaveLength(1);
    lookup = new Response(JSON.stringify({ workflow_runs: [{ display_title: 'lab-window dispatch apps', created_at: '2026-12-19T09:30:12Z' }] }), { status: 200 });
    await r.tick();
    await r.tick();
    expect(calls.filter((u) => u.endsWith('/dispatches'))).toHaveLength(1);
  });
  it('looks for the run after a restart that cut the answer off, and treats 408 as unsure', async () => {
    const p = join(dir, 'c.json');
    const calls: string[] = [];
    const f502 = (async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      return init?.method === 'POST' ? new Response('', { status: 408 }) : new Response(JSON.stringify({ workflow_runs: [{ display_title: 'lab-window dispatch apps', created_at: '2026-12-19T09:30:12Z' }] }), { status: 200 });
    }) as unknown as typeof fetch;
    await withState(p, '2026-12-19T09:30:20Z', f502, async () => {}).tick();
    await withState(p, '2026-12-19T09:31:00Z', f502, async () => {}).tick();
    expect(calls.filter((c) => c.startsWith('POST'))).toHaveLength(1);
  });
});

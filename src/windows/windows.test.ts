import { describe, it, expect } from 'bun:test';
import { dueWindows, missedWindows } from './schedule.js';
import { WindowRunner } from './runner.js';
import { loadWindowSettings } from './index.js';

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
    const s = loadWindowSettings({ GITHUB_KEYS_TOKEN: 'k' });
    expect(s.state === 'ready' && s.settings.token).toBe('k');
    const w = loadWindowSettings({ GITHUB_KEYS_TOKEN: 'k', WINDOWS_TOKEN: 'w' });
    expect(w.state === 'ready' && w.settings.token).toBe('w');
  });
  it('refuses a repository or workflow that is not a plain name', () => {
    expect(loadWindowSettings({ WINDOWS_TOKEN: 't', WINDOWS_REPO: 'a/b/../c' }).state).toBe('misconfigured');
    expect(loadWindowSettings({ WINDOWS_TOKEN: 't', WINDOWS_WORKFLOW: '../x.yml' }).state).toBe('misconfigured');
  });
});

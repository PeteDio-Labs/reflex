import { describe, it, expect, afterEach } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startGuestRestart, mintRestartToken, restartCardConfigured } from './labAction.js';
import { config } from '../config.js';

const saved = { ...config.labAction };
afterEach(() => Object.assign(config.labAction, saved));

type R = { id?: number; html_url: string; created_at: string; display_title?: string };
function fakeGithub(runs: R[], dispatchStatus = 204, opts2: { failLookupAfterDispatch?: boolean } = {}) {
  const calls: Array<{ url: string; method: string; body?: string; auth?: string }> = [];
  let posted = false;
  const orig = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: String(init.method ?? 'GET'), body: init.body as string | undefined, auth: (init.headers as Record<string, string>).Authorization });
    if (String(init.method) === 'POST') { posted = true; return new Response('', { status: dispatchStatus }); }
    if (posted && opts2.failLookupAfterDispatch) throw new Error('network down');
    return new Response(JSON.stringify({ workflow_runs: runs }), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = orig; } };
}
const APP = { appId: '1', installationId: '2', keyPath: '/k' };
const opts = () => ({ now: () => 0, sleep: async () => {}, tries: 2, mint: async () => 'tok', nonce: () => 'abc123' });
const T = 'lab-action guest_restart 222 [solo PET-1069 rabc123]';
const run = (id: number, title: string): R => ({ id, html_url: `https://github.com/o/r/actions/runs/${id}`, created_at: '2026-12-19T06:00:00Z', display_title: title });
const PAGE = { url: 'https://github.com/o/r/actions/workflows/lab-action.yml', found: false };

describe('startGuestRestart', () => {
  it('refuses with no App, and for a guest not on the list, before any request', async () => {
    const g = fakeGithub([]);
    try {
      config.labAction.appId = '';
      await expect(startGuestRestart(222, opts())).rejects.toThrow('LAB_ACTION_APP_ID');
      Object.assign(config.labAction, APP);
      config.labAction.restartVmids = [222];
      await expect(startGuestRestart(223, opts())).rejects.toThrow('restart list');
      expect(g.calls).toEqual([]);
    } finally { g.restore(); }
  });
  it('dispatches guest_restart with the guest and its own request id, and returns only the run that carries that id', async () => {
    const g = fakeGithub([
      run(1, 'lab-action guest_restart 222 [solo PET-1069 rzzz999]'), // another request for the same guest
      run(2, 'lab-action guest_restart 222'), // an older run, no id
      run(9, 'lab-action playbook_apply base/x.yml'),
      run(3, T),
    ]);
    try {
      Object.assign(config.labAction, { ...APP, restartVmids: [222], repo: 'o/r', workflow: 'lab-action.yml' });
      expect(await startGuestRestart(222, opts())).toEqual({ url: 'https://github.com/o/r/actions/runs/3', found: true });
      const post = g.calls.find((c) => c.method === 'POST')!;
      expect(post.url).toContain('/repos/o/r/actions/workflows/lab-action.yml/dispatches');
      expect(JSON.parse(post.body!)).toEqual({ ref: 'main', inputs: { action: 'guest_restart', target: '222', change_id: 'solo', pet: 'PET-1069', request_id: 'rabc123' } });
      expect(post.auth).toBe('Bearer tok');
    } finally { g.restore(); }
  });
  it('says the run was not found, with the workflow page, when only other requests are listed', async () => {
    const g = fakeGithub([run(1, 'lab-action guest_restart 222 [solo PET-1069 rzzz999]'), run(2, 'lab-action guest_restart 222')]);
    try {
      Object.assign(config.labAction, { ...APP, restartVmids: [222], repo: 'o/r', workflow: 'lab-action.yml' });
      expect(await startGuestRestart(222, opts())).toEqual(PAGE);
    } finally { g.restore(); }
  });
  it('fails on a refused dispatch', async () => {
    const g = fakeGithub([], 403);
    try {
      Object.assign(config.labAction, { ...APP, restartVmids: [222], repo: 'o/r', workflow: 'lab-action.yml' });
      await expect(startGuestRestart(222, opts())).rejects.toThrow('HTTP 403');
    } finally { g.restore(); }
  });
  it('keeps the accepted dispatch when the run lookup fails afterwards, and returns the workflow page', async () => {
    const g = fakeGithub([], 204, { failLookupAfterDispatch: true });
    try {
      Object.assign(config.labAction, { ...APP, restartVmids: [222], repo: 'o/r', workflow: 'lab-action.yml' });
      expect(await startGuestRestart(222, opts())).toEqual(PAGE);
      expect(g.calls.some((c) => c.method === 'POST')).toBe(true);
    } finally { g.restore(); }
  });
});

describe('mintRestartToken', () => {
  it('asks for actions:write on the one repository, signs with the App key, and caches until near expiry', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const keyPath = join(mkdtempSync(join(tmpdir(), 'app-')), 'k.pem');
    writeFileSync(keyPath, privateKey);
    const calls: Array<{ url: string; auth: string; body: unknown }> = [];
    const orig = globalThis.fetch;
    const t = 1_800_000_000_000;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, auth: (init.headers as Record<string, string>).Authorization!, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ token: 'ghs_x', expires_at: new Date(t + 3_600_000).toISOString() }), { status: 201 });
    }) as unknown as typeof fetch;
    try {
      Object.assign(config.labAction, { appId: '77', installationId: '88', keyPath, repo: 'PeteDio-Labs/petedio-iac' });
      expect(await mintRestartToken(() => t)).toBe('ghs_x');
      expect(await mintRestartToken(() => t + 60_000)).toBe('ghs_x');
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toContain('/app/installations/88/access_tokens');
      expect(calls[0]!.auth.startsWith('Bearer ey')).toBe(true);
      expect(calls[0]!.body).toEqual({ repositories: ['petedio-iac'], permissions: { actions: 'write' } });
      expect(await mintRestartToken(() => t + 3_300_000)).toBe('ghs_x');
      expect(calls).toHaveLength(2);
    } finally { globalThis.fetch = orig; }
  });
  it('is configured only with all three App values', () => {
    Object.assign(config.labAction, APP);
    expect(restartCardConfigured()).toBe(true);
    for (const k of ['appId', 'installationId', 'keyPath'] as const) {
      Object.assign(config.labAction, APP, { [k]: '' });
      expect(restartCardConfigured()).toBe(false);
    }
  });
});

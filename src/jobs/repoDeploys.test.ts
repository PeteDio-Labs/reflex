import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withOutage, type Alert } from './alert.js';
import { DEPLOY_REPOS, RepoDeploys } from './repoDeploys.js';

const T0 = Date.parse('2026-12-26T22:00:00Z');
const check = (over: Record<string, unknown> = {}) => ({
  id: 1,
  name: 'deploy',
  status: 'completed',
  conclusion: 'failure',
  completed_at: new Date(T0 - 60_000).toISOString(),
  html_url: 'https://github.com/PeteDio-Labs/petedio-search/actions/runs/9/job/1',
  app: { slug: 'github-actions' },
  ...over,
});

function world(runs: unknown[], unreadable = '') {
  const sent: Alert[] = [];
  const lines: string[] = [];
  const watch = new RepoDeploys({
    org: 'PeteDio-Labs',
    github: () => ({
      get: async <T>(_what: string, path: string): Promise<T> => {
        if (unreadable && path.includes(`/${unreadable}/`)) throw new Error('HTTP 404');
        if (path.includes('/check-runs')) return { check_runs: path.includes('/petedio-search/') ? runs : [] } as T;
        return [{ sha: 'a' }, { sha: 'b' }] as T;
      },
    }),
    alert: async (a) => (sent.push(a), true),
    statePath: join(mkdtempSync(join(tmpdir(), 'deploys-')), 'repo-deploys.json'),
    maxAgeMs: 3_600_000,
    log: { info: (m) => lines.push(m), error: (m) => lines.push(m) },
    now: () => T0,
  });
  return { watch, sent, lines };
}

describe('stopped deploys in other repositories', () => {
  test('one message per failed deploy job, however many passes', async () => {
    const { watch, sent } = world([check()]);
    await watch.tick();
    await watch.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message).toBe('A deploy stopped: the deploy job in petedio-search. It may be partly applied. Open the run to see why.');
  });

  test('CI jobs, successes, old failures and other apps stay quiet', async () => {
    const { watch, sent } = world([
      check({ id: 2, name: 'check' }),
      check({ id: 3, conclusion: 'success' }),
      check({ id: 4, completed_at: new Date(T0 - 2 * 3_600_000).toISOString() }),
      check({ id: 5, app: { slug: 'other' } }),
    ]);
    await watch.tick();
    expect(sent).toHaveLength(0);
  });

  test('a repository it cannot read is named', async () => {
    const { watch, lines } = world([], 'medulla');
    await watch.tick();
    const total = Object.keys(DEPLOY_REPOS).length;
    expect(lines).toContain(`[Deploys] read ${total - 1} of ${total} repositories; could not read medulla`);
  });

  test('a Galaxy outage gives Ansible deploys one shared key', async () => {
    const down = (async () => new Response('', { status: 503 })) as unknown as typeof fetch;
    const up = (async () => new Response('{}')) as unknown as typeof fetch;
    const a = { message: 'm', key: 'k1', url: 'u', ansible: true };
    expect((await withOutage(a, down)).key).toBe('deploy-stopped:galaxy');
    expect((await withOutage(a, up)).key).toBe('k1');
    expect((await withOutage({ ...a, ansible: false }, down)).key).toBe('k1');
  });
});

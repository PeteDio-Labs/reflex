/**
 * The lab tool library (PET-668). Proxmox and Kuma run against recorded fixtures through a
 * stub fetch; the git-backed tools run against real throwaway repos.
 *
 * The failure cases matter most: each one is a read that must not come back as an empty
 * success (an unauthorized Proxmox token, an unreachable Kuma, an empty vault).
 */
import { beforeAll, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { GitClone, runGit } from './git.js';
import { gitHistoryTool, parseLog } from './history.js';
import { findHostTool, HostIndex, hostNoteTool, parseFrontmatter, parseInventory, parseInventoryChecked } from './hosts.js';
import { buildLabTools, toolDefinitions } from './index.js';
import { kumaStatusTool } from './kuma.js';
import { labOverviewTool } from './overview.js';
import { PlaneClient, planeItemTool, planeProjectsTool } from './plane.js';
import { ProxmoxClient, pveBackupJobsTool, pveNodeNetworkTool, pveGuestsTool, pveGuestTool } from './proxmox.js';
import { makeTestRepo, type TestRepo } from './testGit.js';
import { callTool, capText, inputJsonSchema, LabToolError, type LabTool, type ToolResult } from './types.js';

const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');
const CA = '-----BEGIN CERTIFICATE-----\nMIIBtest\n-----END CERTIFICATE-----\n';

type Route = (url: string, init?: RequestInit) => Response | Promise<Response>;
function stubFetch(routes: Record<string, Route>, seen: Array<{ url: string; init?: RequestInit }> = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, init });
    for (const [suffix, route] of Object.entries(routes)) if (url.endsWith(suffix)) return route(url, init);
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}
const json = (body: string, status = 200) => () => new Response(body, { status, headers: { 'content-type': 'application/json' } });

function data(r: ToolResult): { source: string; data: Record<string, unknown> } {
  if (!r.ok) throw new Error(`expected success, got: ${r.error}`);
  return JSON.parse(r.text);
}
function error(r: ToolResult): string {
  if (r.ok) throw new Error(`expected an error, got: ${r.text}`);
  return r.error;
}

describe('callTool', () => {
  const echo: LabTool = {
    name: 'echo',
    description: 'test',
    input: z.object({ n: z.number().int().max(3) }),
    async run({ n }) {
      if (n === 2) throw new LabToolError('source said no');
      if (n === 3) throw new Error('secret internals at /etc/x');
      return { source: 'echo', data: { n, pad: 'x'.repeat(5000) } };
    },
  };

  it('refuses invalid input without running the tool', async () => {
    expect(error(await callTool(echo, { n: 9 }))).toContain('invalid input: n:');
    expect(error(await callTool(echo, { n: 1, extra: true }))).toBe('echo: invalid input: input: Unrecognized key(s) in object: \'extra\'');
  });

  it('passes a LabToolError message through and hides any other error', async () => {
    expect(error(await callTool(echo, { n: 2 }))).toBe('echo: source said no');
    const hidden = error(await callTool(echo, { n: 3 }));
    expect(hidden).toBe('echo: internal error (Error)');
    expect(hidden).not.toContain('/etc/x');
  });

  it('caps the output and says what it dropped', async () => {
    const r = await callTool(echo, { n: 1 }, 1000);
    if (!r.ok) throw new Error(r.error);
    expect(r.truncated).toBe(true);
    expect(Buffer.byteLength(r.text)).toBeLessThanOrEqual(1000);
    // The cut answer is still a valid envelope that says it was cut.
    expect(JSON.parse(r.text)).toMatchObject({ truncated: true, note: expect.stringContaining('data cut to fit 1000 bytes') });
  });
});

describe('capText', () => {
  it('never splits a multi-byte character', () => {
    const { text } = capText('é'.repeat(200), 120);
    expect(text).not.toContain('�');
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(120);
  });
});

describe('inputJsonSchema', () => {
  it('converts the shapes the tools use', () => {
    const schema = inputJsonSchema(
      z.object({
        a: z.string().min(1).max(5).describe('A'),
        b: z.number().int().min(1).max(50).default(15),
        c: z.enum(['x', 'y']).optional(),
      }),
    );
    expect(schema).toEqual({
      type: 'object',
      properties: {
        a: { type: 'string', minLength: 1, maxLength: 5, description: 'A' },
        b: { type: 'integer', minimum: 1, maximum: 50, default: 15 },
        c: { type: 'string', enum: ['x', 'y'] },
      },
      required: ['a'],
      additionalProperties: false,
    });
  });

  it('throws on a shape it does not know, so a wrong schema cannot ship', () => {
    expect(() => inputJsonSchema(z.object({ a: z.record(z.string()) }))).toThrow('unsupported');
  });
});

describe('list_guests and get_guest', () => {
  const cfg = { baseUrl: 'https://192.168.50.10:8006', tokenId: 'lab-agent@pve!audit', tokenSecret: 's3cret', caPem: CA };
  const ok = {
    '/cluster/resources?type=vm': json(fixture('pve-cluster-resources.json')),
    '/nodes/pve03/lxc/235/config': json(fixture('pve-lxc-235-config.json')),
  };

  it('lists guests without templates, sorted, and sends a GET with the token and the CA', async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const tool = pveGuestsTool(new ProxmoxClient({ ...cfg, fetch: stubFetch(ok, seen) }));
    const out = data(await callTool(tool, {}));
    const guests = out.data.guests as Array<{ vmid: number; memMiB: number; tags: string[] }>;
    expect(guests.map((g) => g.vmid)).toEqual([110, 235, 236]);
    expect(guests[1]).toMatchObject({ vmid: 235, node: 'pve03', status: 'running', memMiB: 4096, maxMemMiB: 8192, tags: ['core', 'plane'] });
    expect(out.source).toBe('3 guests from Proxmox cluster/resources');
    expect(seen[0]!.url).toBe('https://192.168.50.10:8006/api2/json/cluster/resources?type=vm');
    expect(seen[0]!.init?.method).toBe('GET');
    expect((seen[0]!.init?.headers as Record<string, string>).Authorization).toBe('PVEAPIToken=lab-agent@pve!audit=s3cret');
    expect((seen[0]!.init as { tls?: { ca?: string } }).tls?.ca).toBe(CA);
  });

  it('filters by node and status and says how many it read before filtering', async () => {
    const tool = pveGuestsTool(new ProxmoxClient({ ...cfg, fetch: stubFetch(ok) }));
    const out = data(await callTool(tool, { node: 'pve02', status: 'running' }));
    expect((out.data.guests as unknown[]).length).toBe(1);
    expect(out.source).toBe('3 guests from Proxmox cluster/resources, 1 after node pve02, status running');
  });

  it('reports an unauthorized token as an error', async () => {
    const tool = pveGuestsTool(new ProxmoxClient({ ...cfg, fetch: stubFetch({ '/cluster/resources?type=vm': json('{"data":null}', 401) }) }));
    expect(error(await callTool(tool, {}))).toBe('list_guests: Proxmox refused the token lab-agent@pve!audit (HTTP 401)');
  });

  it('reports a token that sees no guests as an error, not an empty lab', async () => {
    const tool = pveGuestsTool(new ProxmoxClient({ ...cfg, fetch: stubFetch({ '/cluster/resources?type=vm': json('{"data":[]}') }) }));
    expect(error(await callTool(tool, {}))).toContain('returned 0 guests');
  });

  it('reports an unreachable node as an error and leaks no secret', async () => {
    const down = (() => Promise.reject(new TypeError('connect ECONNREFUSED'))) as unknown as typeof fetch;
    const tool = pveGuestsTool(new ProxmoxClient({ ...cfg, fetch: down }));
    const e = error(await callTool(tool, {}));
    expect(e).toContain('unreachable (connect ECONNREFUSED)');
    expect(e).not.toContain('s3cret');
  });

  it('reports a node that does not answer in time as an error', async () => {
    const hang = ((_u: string, init?: RequestInit) =>
      new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)))) as unknown as typeof fetch;
    const tool = pveGuestsTool(new ProxmoxClient({ ...cfg, timeoutMs: 20, fetch: hang }));
    expect(error(await callTool(tool, {}))).toContain('no answer within 20 ms');
  });

  it('summarizes one guest and drops secret-bearing keys', async () => {
    const tool = pveGuestTool(new ProxmoxClient({ ...cfg, fetch: stubFetch(ok) }));
    const out = data(await callTool(tool, { vmid: 235 }));
    const config = out.data.config as Record<string, unknown>;
    expect(config).toMatchObject({ hostname: 'plane-235', cores: 4, features: 'keyctl=1,nesting=1' });
    expect(config).not.toHaveProperty('password');
    expect(config).not.toHaveProperty('ssh-public-keys');
    expect(config).not.toHaveProperty('digest');
    expect(config).not.toHaveProperty('description');
    expect(out.source).toContain('/nodes/pve03/lxc/235/config');
  });

  it('says how many guests it searched when a VMID is missing', async () => {
    const tool = pveGuestTool(new ProxmoxClient({ ...cfg, fetch: stubFetch(ok) }));
    expect(error(await callTool(tool, { vmid: 999 }))).toBe('get_guest: no guest 999 among 3 guests in cluster/resources');
  });

  it('refuses to start without a CA or over plain http, so TLS is never unverified', () => {
    expect(() => new ProxmoxClient({ ...cfg, caPem: '' })).toThrow('CA PEM');
    expect(() => new ProxmoxClient({ ...cfg, baseUrl: 'http://192.168.50.10:8006' })).toThrow('https://');
  });
});

describe('check_monitors', () => {
  const cfg = { baseUrl: 'http://192.168.50.4:3001', slug: 'fault-study' };
  const ok = {
    '/api/status-page/fault-study': json(fixture('kuma-status-page.json')),
    '/api/status-page/heartbeat/fault-study': json(fixture('kuma-heartbeat.json')),
  };

  it('reads each monitor, when its state began, and its uptime', async () => {
    const out = data(await callTool(kumaStatusTool({ ...cfg, fetch: stubFetch(ok) }), {}));
    const monitors = out.data.monitors as Array<Record<string, unknown>>;
    expect(out.source).toBe('3 monitors from Uptime Kuma status page "fault-study", 2 not up');
    expect(monitors[0]).toMatchObject({ name: 'vault-223', group: 'Core', status: 'down', since: '2026-10-19 07:00:20', message: '503 - sealed', uptime24h: 95.12 });
    expect(monitors[1]).toMatchObject({ name: 'plane-235', status: 'up', uptime24h: 100 });
    expect(monitors[2]).toMatchObject({ name: 'plex-gpu', status: 'no beats', lastBeat: null });
  });

  it('returns only monitors that are not up, when asked', async () => {
    const out = data(await callTool(kumaStatusTool({ ...cfg, fetch: stubFetch(ok) }), { only: 'not_up' }));
    expect((out.data.monitors as Array<{ name: string }>).map((m) => m.name)).toEqual(['vault-223', 'plex-gpu']);
  });

  it('reports an unreachable Kuma as an error', async () => {
    const down = (() => Promise.reject(new TypeError('connect EHOSTUNREACH'))) as unknown as typeof fetch;
    expect(error(await callTool(kumaStatusTool({ ...cfg, fetch: down }), {}))).toContain('unreachable (connect EHOSTUNREACH)');
  });

  it('reports a status page with no monitors as an error, not as all up', async () => {
    const empty = stubFetch({ ...ok, '/api/status-page/fault-study': json('{"publicGroupList":[]}') });
    expect(error(await callTool(kumaStatusTool({ ...cfg, fetch: empty }), {}))).toContain('lists 0 monitors');
  });

  it('reports a heartbeat answer with no heartbeatList as an error, not as "no beats"', async () => {
    const odd = stubFetch({ ...ok, '/api/status-page/heartbeat/fault-study': json('{}') });
    expect(error(await callTool(kumaStatusTool({ ...cfg, fetch: odd }), {}))).toContain('has no heartbeatList');
  });

  it('reports a missing status page as an error', async () => {
    const gone = stubFetch({ '/api/status-page/heartbeat/fault-study': json('{}'), '/api/status-page/fault-study': json('{}', 404) });
    expect(error(await callTool(kumaStatusTool({ ...cfg, fetch: gone }), {}))).toContain('HTTP 404');
  });
});

const PLANE_NOTE = `---
type: host
kind: lxc
vmid: 235
host: plane-235
address: 192.168.50.235
node: pve03
status: live
verified: 2026-09-06 # checked against pct
---
# 235 · plane-235

Plane CE.
`;
const QBIT_NOTE = PLANE_NOTE.replace(/235/g, '110').replace('plane-110', 'qbittorrent-vpn').replace('pve03', 'pve02');
const INVENTORY = `---
type: index
---
# Hosts

| VMID | Name | State | Block |
|---|---|---|---|
| 999 | not-live | running | History table, must be skipped |

## Live inventory — ground-truthed 2026-09-10

### pve02 · \`192.168.50.11\`

| VMID | Name | State | Block |
|---|---|---|---|
| 110 | [[110-qbittorrent-vpn\\|qbittorrent-vpn]] | running | Media — beside the disks |

### pve03 · \`192.168.50.10\`

| VMID | Name | State | Block |
|---|---|---|---|
| 235 | [[235-plane\\|plane-235]] | running | Core — the tracker |

## Gone

| 242 | resume | destroyed | gone |
`;

describe('vault notes', () => {
  it('parses frontmatter and drops trailing comments', () => {
    expect(parseFrontmatter(PLANE_NOTE).frontmatter).toMatchObject({ vmid: '235', node: 'pve03', verified: '2026-09-06' });
  });

  it('reads only the live inventory rows, with their node', () => {
    expect(parseInventory(INVENTORY)).toEqual([
      { vmid: 110, name: 'qbittorrent-vpn', state: 'running', node: 'pve02', block: 'Media' },
      { vmid: 235, name: 'plane-235', state: 'running', node: 'pve03', block: 'Core' },
    ]);
  });

  it('names every table row it could not read, and skips headers, separators and other sections', () => {
    expect(parseInventoryChecked(INVENTORY).skipped).toEqual([]);
    const broken = INVENTORY.replace('| 235 |', '| 23x |').replace('| 110 | [[110-qbittorrent-vpn\\|qbittorrent-vpn]] | running |', '| 110 | qbit');
    const out = parseInventoryChecked(broken);
    expect(out.rows).toEqual([]);
    expect(out.skipped).toEqual([
      'Hosts/hosts-inventory.md under pve02: cannot read the row "| 110 | qbit Media — beside the disks |"',
      expect.stringContaining('under pve03: cannot read the row "| 23x |'),
    ]);
  });

  it('names rows above the first node heading and rows with no leading pipe', () => {
    const text = `## Live inventory

| VMID | Name | State | Block |
|---|---|---|---|
| 301 | orphan | running | Core |

### pve03

| VMID | Name | State | Block |
|---|---|---|---|
235 | plane | running | Core
| 237 | media-dash | running | Media |
`;
    const out = parseInventoryChecked(text);
    expect(out.rows.map((r) => r.vmid)).toEqual([237]);
    expect(out.skipped).toEqual([
      'Hosts/hosts-inventory.md above the first ### node heading: cannot read the row "| 301 | orphan | running | Core |"',
      'Hosts/hosts-inventory.md under pve03: cannot read the row "235 | plane | running | Core"',
    ]);
  });

  describe('the drift view of a clone', () => {
    it('lists a Hosts/ file with no host frontmatter and a row it cannot read', async () => {
      const repo = await makeTestRepo();
      await repo.commit(
        {
          'Hosts/235-plane.md': PLANE_NOTE,
          'Hosts/oops.md': 'no frontmatter at all\n',
          'Hosts/hosts-inventory.md': INVENTORY.replace('| 235 |', '| 23x |'),
        },
        'Add notes',
      );
      const loaded = await new HostIndex(new GitClone('petedio-vault', repo.clone, 'main', 0)).load();
      expect(loaded.unparsed).toEqual([
        expect.stringContaining('Hosts/hosts-inventory.md under pve03: cannot read the row'),
        'Hosts/oops.md has no `type: host` frontmatter, so it is not read as a host note',
      ]);
    });
  });

  describe('against a clone', () => {
    let repo: TestRepo;
    let index: HostIndex;
    beforeAll(async () => {
      repo = await makeTestRepo();
      await repo.commit(
        {
          'Hosts/235-plane.md': PLANE_NOTE,
          'Hosts/110-qbittorrent-vpn.md': QBIT_NOTE,
          'Hosts/hosts-inventory.md': INVENTORY,
          'Systems/plane.md': '---\ntype: system\n---\n',
        },
        'Add host notes',
      );
      index = new HostIndex(new GitClone('petedio-vault', repo.clone, 'main', 0));
    });

    it('finds a host by VMID, with its inventory row and the commit it read', async () => {
      const out = data(await callTool(findHostTool(index), { query: '235' }));
      expect(out.data.notes).toEqual([expect.objectContaining({ file: 'Hosts/235-plane.md', vmid: '235', node: 'pve03' })]);
      expect(out.data.inventory).toEqual([expect.objectContaining({ vmid: 235, node: 'pve03' })]);
      expect(out.source).toMatch(/^2 host notes and 2 inventory rows from petedio-vault at [0-9a-f]{7} \(/);
    });

    it('finds a host by name and says when nothing matches', async () => {
      expect((data(await callTool(findHostTool(index), { query: 'qbittorrent' })).data.notes as unknown[]).length).toBe(1);
      expect(data(await callTool(findHostTool(index), { query: 'nothing-here' })).data.note).toContain('no host note');
    });

    it('reads one note, and refuses an ambiguous query', async () => {
      const out = data(await callTool(hostNoteTool(index), { query: 'plane' }));
      expect(out.data.body).toContain('Plane CE.');
      expect(error(await callTool(hostNoteTool(index), { query: '192.168.50' }))).toContain('matches 2 notes');
    });

    it('serves the last good commit when a fetch fails, and marks it stale', async () => {
      const broken = new GitClone('petedio-vault', repo.clone, 'main', 0, async (dir, args) => {
        if (args[0] === 'fetch') throw new Error('git fetch exited 128: could not read from remote');
        return runGit(dir, args);
      });
      const out = data(await callTool(findHostTool(new HostIndex(broken)), { query: '235' }));
      expect(out.source).toContain('STALE: last fetch failed (git fetch exited 128: could not read from remote)');
    });

    it('reads a note whose name is not ASCII', async () => {
      await repo.commit({ 'Hosts/239-café.md': PLANE_NOTE.replace(/235/g, '239').replace('plane-239', 'cafe-239') }, 'Add café');
      expect((data(await callTool(findHostTool(index), { query: '239' })).data.notes as unknown[]).length).toBe(1);
    });

    it('picks up a new commit on origin', async () => {
      await repo.commit({ 'Hosts/238-usaa.md': PLANE_NOTE.replace(/235/g, '238').replace('plane-238', 'usaa-238') }, 'Add usaa');
      const out = data(await callTool(findHostTool(index), { query: 'usaa' }));
      expect(out.source).toMatch(/^4 host notes/);
    });
  });

  it('reports a vault with no host notes as an error', async () => {
    const repo = await makeTestRepo();
    await repo.commit({ 'Hosts/hosts-inventory.md': INVENTORY }, 'Inventory only');
    const tool = findHostTool(new HostIndex(new GitClone('petedio-vault', repo.clone, 'main', 0)));
    expect(error(await callTool(tool, { query: '235' }))).toContain('read 0 host notes');
  });

  it('reports a clone that does not exist as an error', async () => {
    const tool = findHostTool(new HostIndex(new GitClone('petedio-vault', '/nonexistent/clone', 'main', 0)));
    expect(error(await callTool(tool, { query: '235' }))).toContain('petedio-vault clone has no readable main');
  });
});

describe('get_git_history', () => {
  let tool: LabTool;
  beforeAll(async () => {
    const repo = await makeTestRepo();
    await repo.commit({ 'environments/homelab/plane.tf': 'a' }, 'PET-600: add plane (#10)');
    await repo.commit({ 'ansible/x.yml': 'b' }, 'PET-617: wire the gateway, refs PET-617 and PET-645');
    await repo.commit({ 'environments/homelab/plane.tf': 'c' }, 'PET-660: give plane a claude user');
    tool = gitHistoryTool([new GitClone('petedio-iac', repo.clone, 'main', 0)]);
  });

  it('lists commits newest first with their PET keys', async () => {
    const out = data(await callTool(tool, { repo: 'petedio-iac', limit: 2 }));
    const commits = out.data.commits as Array<{ subject: string; pet: string[]; sha: string }>;
    expect(commits.map((c) => c.subject)).toEqual(['PET-660: give plane a claude user', 'PET-617: wire the gateway, refs PET-617 and PET-645']);
    expect(commits[1]!.pet).toEqual(['PET-617', 'PET-645']);
    expect(commits[0]!.sha).toMatch(/^[0-9a-f]{7}$/);
    expect(out.source).toMatch(/^2 commits from petedio-iac at [0-9a-f]{7}/);
  });

  it('reads PDL keys beside PET keys', () => {
    const [c] = parseLog('abcdef1234\x1f2026-10-21\x1fPedro\x1fPDL-3: follow PET-730 and PET-730');
    expect(c!.pet).toEqual(['PDL-3', 'PET-730']);
  });

  it('filters by path and by text', async () => {
    const byPath = data(await callTool(tool, { repo: 'petedio-iac', path: 'environments/homelab/plane.tf' }));
    expect((byPath.data.commits as unknown[]).length).toBe(2);
    expect(byPath.source).toContain('matching path environments/homelab/plane.tf');
    const byText = data(await callTool(tool, { repo: 'petedio-iac', text: 'gateway' }));
    expect((byText.data.commits as Array<{ pet: string[] }>)[0]!.pet).toContain('PET-617');
  });

  it('refuses a path that could be read as an option or leave the repo', async () => {
    for (const path of ['--output=/tmp/x', '../etc', 'a/../../b', 'a b', 'a;rm']) {
      expect(error(await callTool(tool, { repo: 'petedio-iac', path }))).toContain('must be a plain repo-relative path');
    }
  });

  it('treats text as a fixed string, not an option', async () => {
    const out = data(await callTool(tool, { repo: 'petedio-iac', text: '--all' }));
    expect(out.data.commits).toEqual([]);
  });

  it('refuses a repo it does not hold', async () => {
    expect(error(await callTool(tool, { repo: 'petedio-vault' }))).toContain('invalid input: repo');
  });
});

describe('get_plane_item and list_plane_projects', () => {
  const PROJECT = '2b962587-cfc8-404d-bbfc-d57c3a60e07f';
  const FOL = '11111111-1111-4111-8111-111111111111';
  const cfg = { baseUrl: 'http://plane.test:8080', workspace: 'petedio', identifiers: ['PET', 'FOL'], token: 'plane_api_secret' };
  const projects = json(
    JSON.stringify({ results: [{ id: PROJECT, identifier: 'PET', name: 'PeteDio' }, { id: FOL, identifier: 'FOL', name: 'Folio' }] }),
  );
  const states = json(JSON.stringify({ results: [{ id: 's1', name: 'In Review' }, { id: 's2', name: 'Done' }] }));
  const item = (name: string, state: string, project = PROJECT) =>
    json(JSON.stringify({ id: 'i1', name, state, project, updated_at: '2026-10-19T07:21:32Z' }));
  const P = '/projects/?per_page=100';
  const S = `/projects/${PROJECT}/states/?per_page=100`;
  const client = (routes: Record<string, Route>, seen: Array<{ url: string; init?: RequestInit }> = []) =>
    new PlaneClient({ ...cfg, fetch: stubFetch(routes, seen) });
  const tool = (routes: Record<string, Route>, seen: Array<{ url: string; init?: RequestInit }> = []) => planeItemTool(client(routes, seen));

  it('resolves the project from the key, names each item, and sends the token only to Plane', async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const out = data(
      await callTool(
        tool(
          { [P]: projects, [S]: states, '/work-items/PET-672/': item('Plane read tool', 's1'), '/work-items/PET-1/': () => new Response('{}', { status: 404 }) },
          seen,
        ),
        { keys: ['PET-672', 'PET-1', 'PET-672'] },
      ),
    );
    expect(out.source).toBe('1 of 2 items found in Plane');
    expect(out.data.items).toEqual([
      { key: 'PET-672', found: true, title: 'Plane read tool', state: 'In Review', updated: '2026-10-19T07:21:32Z' },
      { key: 'PET-1', found: false },
    ]);
    // One projects call, one states call, then one call per distinct key.
    expect(seen).toHaveLength(4);
    expect(seen.every((s) => s.url.startsWith('http://plane.test:8080/api/v1/workspaces/petedio/'))).toBe(true);
    expect(seen.every((s) => (s.init?.method ?? 'GET') === 'GET')).toBe(true);
    expect(seen.every((s) => (s.init?.headers as Record<string, string>)['X-API-Key'] === 'plane_api_secret')).toBe(true);
  });

  it('reads items from two projects in one call, each against its own states', async () => {
    const out = data(
      await callTool(
        tool({
          [P]: projects,
          [S]: states,
          [`/projects/${FOL}/states/?per_page=100`]: json(JSON.stringify({ results: [{ id: 'f1', name: 'Backlog' }] })),
          '/work-items/PET-5/': item('a', 's2'),
          '/work-items/FOL-2/': item('b', 'f1', FOL),
        }),
        { keys: ['PET-5', 'FOL-2'] },
      ),
    );
    expect(out.data.items).toMatchObject([{ key: 'PET-5', state: 'Done' }, { key: 'FOL-2', state: 'Backlog' }]);
  });

  it('names the identifiers Plane lists when a key names no project', async () => {
    const t = tool({ [P]: projects });
    expect(error(await callTool(t, { keys: ['ZZZ-1'] }))).toContain('ZZZ is not readable here; allowed: FOL, PET');
  });

  it('refuses a project outside the allowlist without asking Plane', async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const t = tool({ [P]: projects }, seen);
    expect(error(await callTool(t, { keys: ['GOOF-1'] }))).toContain('GOOF is not readable here; allowed: FOL, PET');
    expect(seen.filter((x) => x.url.includes('work-items'))).toHaveLength(0);
  });

  it('lists projects with list_plane_projects, and fails on none', async () => {
    const out = data(await callTool(planeProjectsTool(client({ [P]: projects })), {}));
    expect(out.source).toBe('2 projects listed by Plane');
    expect(out.data.projects).toEqual([
      { identifier: 'FOL', name: 'Folio', id: FOL },
      { identifier: 'PET', name: 'PeteDio', id: PROJECT },
    ]);
    expect(error(await callTool(planeProjectsTool(client({ [P]: json('{"results":[]}') })), {}))).toContain('none of the allowed projects');
  });

  it('fails on a 200 with a null body, a state Plane does not list, and a redirect', async () => {
    const nul = tool({ [P]: projects, [S]: states, '/work-items/PET-672/': json('null') });
    expect(error(await callTool(nul, { keys: ['PET-672'] }))).toContain('not a work item');
    const lost = tool({ [P]: projects, [S]: states, '/work-items/PET-672/': item('x', 'nope') });
    expect(error(await callTool(lost, { keys: ['PET-672'] }))).toContain('does not list');
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    await callTool(tool({ [P]: projects, [S]: states, '/work-items/PET-672/': item('x', 's1') }, seen), { keys: ['PET-672'] });
    expect(seen.every((s) => s.init?.redirect === 'error')).toBe(true);
  });

  it('fails when every key answers 404, since that may be a missing route', async () => {
    const t = tool({ [P]: projects, [S]: states });
    expect(error(await callTool(t, { keys: ['PET-1', 'PET-2'] }))).toContain('404 for all 2 key(s)');
  });

  it('refetches the states once when an item names a state it has not seen', async () => {
    let calls = 0;
    const growing: Route = () => {
      calls++;
      const rows = calls === 1 ? [{ id: 's1', name: 'In Review' }] : [{ id: 's1', name: 'In Review' }, { id: 's3', name: 'Blocked' }];
      return new Response(JSON.stringify({ results: rows }), { status: 200 });
    };
    const t = tool({ [P]: projects, [S]: growing, '/work-items/PET-672/': item('x', 's3') });
    const out = data(await callTool(t, { keys: ['PET-672'] }));
    expect((out.data.items as Array<{ state: string }>)[0]!.state).toBe('Blocked');
    expect(calls).toBe(2);
  });

  it('fails the call when the token is refused, never reporting items as missing', async () => {
    const denied = tool({ [P]: () => new Response('no', { status: 401 }) });
    expect(error(await callTool(denied, { keys: ['PET-672'] }))).toContain('refused the Pulse token');
    const mid = tool({ [P]: projects, [S]: states, '/work-items/PET-672/': () => new Response('x', { status: 502 }) });
    expect(error(await callTool(mid, { keys: ['PET-672'] }))).toContain('HTTP 502');
  });

  it('fails on no states, a body that is not a work item, and an item from another project', async () => {
    const none = tool({ [P]: projects, [S]: json('{"results":[]}') });
    expect(error(await callTool(none, { keys: ['PET-672'] }))).toContain('0 states');
    const odd = tool({ [P]: projects, [S]: states, '/work-items/PET-672/': json('{"error":"Page not found."}') });
    expect(error(await callTool(odd, { keys: ['PET-672'] }))).toContain('not a work item');
    const other = tool({ [P]: projects, [S]: states, '/work-items/PET-672/': item('x', 's1', 'other-project') });
    expect(error(await callTool(other, { keys: ['PET-672'] }))).toContain('other than PET');
  });

  it('refuses malformed keys, and more than ten', async () => {
    const t = tool({});
    for (const bad of ['../x', 'pet-1', 'PET-1/../x', 'PET-123456']) {
      expect(error(await callTool(t, { keys: [bad] }))).toContain('must look like PET-123');
    }
    expect(error(await callTool(t, { keys: Array.from({ length: 11 }, (_, i) => `PET-${i + 1}`) }))).toContain('invalid input');
    expect(error(await callTool(t, { keys: [] }))).toContain('invalid input');
  });
});

describe('buildLabTools', () => {
  it('builds every tool, and each one has a valid input schema', () => {
    const clone = new GitClone('petedio-iac', '/nonexistent');
    const tools = buildLabTools({
      vault: new GitClone('petedio-vault', '/nonexistent'),
      history: [clone],
      proxmox: { baseUrl: 'https://x:8006', tokenId: 'a@pve!b', tokenSecret: 'c', caPem: CA },
      kuma: { baseUrl: 'http://x:3001', slug: 'fault-study' },
      secrets: { addr: 'https://x:8200', token: 't', caPem: CA },
      deskHealthUrl: 'http://127.0.0.1:3015/health',
      units: ['pete-bot.service', 'lab-agent.service'],
    });
    const defs = toolDefinitions(tools);
    expect(defs.map((d) => d.name)).toEqual([
      'get_overview', 'find_host', 'get_host_note', 'list_guests', 'get_guest', 'list_backup_jobs', 'get_node_network', 'check_monitors', 'get_git_history', 'check_merge_desk', 'check_services', 'check_secrets',
    ]);
    // get_plane_item and list_plane_projects join only when a Plane token is configured.
    const withPlane = buildLabTools({
      vault: new GitClone('petedio-vault', '/nonexistent'),
      history: [clone],
      proxmox: { baseUrl: 'https://x:8006', tokenId: 'a@pve!b', tokenSecret: 'c', caPem: CA },
      kuma: { baseUrl: 'http://x:3001', slug: 'fault-study' },
      secrets: { addr: 'https://x:8200', token: 't', caPem: CA },
      deskHealthUrl: 'http://127.0.0.1:3015/health',
      plane: { baseUrl: 'http://x:8080', workspace: 'petedio', identifiers: ['PET'], token: 't' },
      units: ['pete-bot.service', 'lab-agent.service'],
    });
    expect([...withPlane.keys()].slice(-2)).toEqual(['get_plane_item', 'list_plane_projects']);
    // The schema of every tool, get_plane_item's array included, must render.
    const planeDef = toolDefinitions(withPlane).find((d) => d.name === 'get_plane_item')!;
    expect(planeDef.input_schema).toEqual({
      type: 'object',
      properties: { keys: { type: 'array', items: { type: 'string', pattern: '^[A-Z][A-Z0-9]{1,9}-\\d{1,5}$' }, minItems: 1, maxItems: 10 } },
      required: ['keys'],
      additionalProperties: false,
    });
    for (const d of defs) {
      expect(d.input_schema.type).toBe('object');
      expect(d.description.length).toBeGreaterThan(40);
    }
  });
});

describe('get_overview', () => {
  const stub = (name: string, out: () => { source: string; data: unknown }): LabTool => ({
    name,
    description: 'stub',
    input: z.object({}),
    run: async () => out(),
  });
  const failing = (name: string, message = 'unreachable'): LabTool => ({
    name,
    description: 'stub',
    input: z.object({}),
    run: async () => {
      throw new LabToolError(message);
    },
  });
  const healthy = () => [
    stub('check_monitors', () => ({ source: 's', data: { monitors: [{ name: 'plex', status: 'up', since: null, message: '' }, { name: 'qbit', status: 'down', since: '2026-11-05T01:00:00Z', message: 'timeout' }] } })),
    stub('list_guests', () => ({ source: 's', data: { guests: [{ vmid: 235, name: 'plane', node: 'pve03', status: 'running' }, { vmid: 249, name: 'forgejo', node: 'pve02', status: 'stopped' }] } })),
    stub('check_merge_desk', () => ({ source: 's', data: { desk: { mode: 'live', lastPollAt: '2026-11-05T01:00:00Z', lastPollError: null } } })),
    stub('check_services', () => ({ source: 's', data: { units: [{ unit: 'pete-bot.service', active: 'active', sub: 'running', restarts: 0, result: 'success' }] } })),
  ];
  const NOW = Date.parse('2026-11-05T01:10:00Z');
  const tool = (list: LabTool[]) => labOverviewTool(new Map(list.map((t) => [t.name, t])), () => NOW);

  it('folds four sources into one attention list and says how much it read', async () => {
    const out = data(await callTool(tool(healthy()), {}));
    expect(out.source).toBe('4 of 4 sections read: 2 monitors, 2 guests, desk, 1 units; 2 to look at');
    expect(out.data.allSectionsRead).toBe(true);
    expect(out.data.attention).toEqual(['monitor qbit is down', 'guest 249 forgejo is stopped']);
  });

  it('reports a quiet lab as nothing to look at, with the counts that back it', async () => {
    const quiet = healthy();
    quiet[0] = stub('check_monitors', () => ({ source: 's', data: { monitors: [{ name: 'plex', status: 'up', since: null, message: '' }] } }));
    quiet[1] = stub('list_guests', () => ({ source: 's', data: { guests: [{ vmid: 235, name: 'plane', node: 'pve03', status: 'running' }] } }));
    const out = data(await callTool(tool(quiet), {}));
    expect(out.data.attention).toEqual([]);
    expect(out.source).toContain('1 monitors, 1 guests');
  });

  it('names a section that failed, and never reads it as healthy', async () => {
    const list = healthy();
    list[0] = failing('check_monitors', 'Uptime Kuma: no answer within 8000 ms');
    const out = data(await callTool(tool(list), {}));
    expect(out.data.allSectionsRead).toBe(false);
    expect(out.source).toContain('3 of 4 sections read');
    expect(out.data.attention).toEqual(['monitors: could not be read (Uptime Kuma: no answer within 8000 ms)', 'guest 249 forgejo is stopped']);
    expect((out.data.sections as { monitors: { ok: boolean } }).monitors.ok).toBe(false);
  });

  it('flags a desk that stopped polling without an error, and a source with the wrong shape', async () => {
    const list = healthy();
    list[2] = stub('check_merge_desk', () => ({ source: 's', data: { desk: { mode: 'live', lastPollAt: '2026-11-04T01:00:00Z', lastPollError: null } } }));
    list[3] = stub('check_services', () => ({ source: 's', data: {} }));
    const out = data(await callTool(tool(list), {}));
    expect(out.data.attention).toContain('desk has not polled in the last hour (last poll 2026-11-04T01:00:00Z)');
    expect(out.data.attention).toContain('services: could not be read (the source answered with no "units" list)');
    const never = healthy();
    never[2] = stub('check_merge_desk', () => ({ source: 's', data: { desk: { mode: 'live', lastPollAt: null, lastPollError: null } } }));
    expect(data(await callTool(tool(never), {})).data.attention).toContain('desk has not polled in the last hour (last poll never)');
  });

  it('says Codex is out of quota, and keeps unknown as unknown', async () => {
    const blocked = healthy();
    blocked[2] = stub('check_merge_desk', () => ({
      source: 's',
      data: { desk: { mode: 'live', lastPollAt: '2026-11-05T01:00:00Z', lastPollError: null, codex: { state: 'blocked', at: '2026-11-05T00:30:00Z', blockedBy: '5-hour', limits: ['5-hour: 100.0% used, limit 95.0%, resets Nov 5 4:58 PM ET (over)'] } } },
    }));
    const out = data(await callTool(tool(blocked), {}));
    expect(out.data.attention).toContain('Codex is out of quota (blocked by 5-hour) since 2026-11-05T00:30:00Z: 5-hour: 100.0% used, limit 95.0%, resets Nov 5 4:58 PM ET (over)');
    const sections = out.data.sections as { desk: { codex: { state: string } } };
    expect(sections.desk.codex.state).toBe('blocked');
    // A desk that reports nothing about Codex reads as unknown, never as ok, and adds nothing to attention.
    const plain = data(await callTool(tool(healthy()), {}));
    expect((plain.data.sections as { desk: { codex: { state: string } } }).desk.codex.state).toBe('unknown');
    expect(plain.data.attention).toEqual(['monitor qbit is down', 'guest 249 forgejo is stopped']);
  });

  it('flags a desk poll error and an inactive unit', async () => {
    const list = healthy();
    list[2] = stub('check_merge_desk', () => ({ source: 's', data: { desk: { mode: 'live', lastPollAt: null, lastPollError: 'GitHub 502' } } }));
    list[3] = stub('check_services', () => ({ source: 's', data: { units: [{ unit: 'lab-agent.service', active: 'failed', sub: 'failed', restarts: 3, result: 'exit-code' }] } }));
    const out = data(await callTool(tool(list), {}));
    expect(out.data.attention).toContain('desk poll error: GitHub 502');
    expect(out.data.attention).toContain('unit lab-agent.service is failed/failed');
  });

  it('fails the call when every source fails, and when a source tool is missing', async () => {
    const all = ['check_monitors', 'list_guests', 'check_merge_desk', 'check_services'].map((n) => failing(n));
    expect(error(await callTool(tool(all), {}))).toContain('every source failed');
    const missing = data(await callTool(tool(healthy().slice(1)), {}));
    expect(missing.data.allSectionsRead).toBe(false);
    expect(missing.data.attention).toContain('monitors: could not be read (check_monitors is not offered by this server)');
  });
});

describe('list_backup_jobs', () => {
  const cfg = { baseUrl: 'https://192.168.50.10:8006', tokenId: 'lab-agent@pve!audit', tokenSecret: 's3cret', caPem: CA };
  const jobs = '{"data":[{"id":"backup-a","schedule":"02:00","storage":"minio","all":1,"mode":"snapshot","enabled":1},{"id":"backup-b","schedule":"sun 03:00","storage":"minio","vmid":"110,236","mode":"stop","enabled":0}]}';
  const t02 = '/nodes/pve02/tasks?typefilter=vzdump&limit=20';
  const t03 = '/nodes/pve03/tasks?typefilter=vzdump&limit=20';
  const routes = (tasks: Record<string, Route>): Record<string, Route> => ({
    '/cluster/backup': json(jobs),
    '/nodes': json('{"data":[{"node":"pve02"},{"node":"pve03"}]}'),
    ...tasks,
  });
  const okTasks = {
    [t02]: json('{"data":[{"starttime":1766200000,"endtime":1766200100,"status":"OK"}]}'),
    [t03]: json('{"data":[{"starttime":1766300000,"endtime":1766300100,"status":"job errors"},{"starttime":1766100000,"endtime":1766100100,"status":"OK"}]}'),
  };

  it('lists jobs with their scope and the newest run on any node', async () => {
    const out = data(await callTool(pveBackupJobsTool(new ProxmoxClient({ ...cfg, fetch: stubFetch(routes(okTasks)) })), {}));
    const list = out.data.jobs as Array<{ id: string; enabled: boolean; scope: string; lastRun: { node: string; status: string } }>;
    expect(list.map((j) => [j.id, j.enabled, j.scope])).toEqual([['backup-a', true, 'all guests'], ['backup-b', false, 'VMIDs 110,236']]);
    expect(list[0]!.lastRun).toMatchObject({ node: 'pve03', status: 'job errors' });
    expect(out.source).toContain('2 jobs (1 enabled)');
    expect(out.source).toContain('2 node(s)');
  });

  it('names a node whose tasks cannot be read instead of skipping it', async () => {
    const out = data(await callTool(pveBackupJobsTool(new ProxmoxClient({ ...cfg, fetch: stubFetch(routes({ ...okTasks, [t02]: json('{}', 500) })) })), {}));
    expect(out.source).toContain('1 node(s)');
    expect(out.source).toContain('not read: pve02');
  });

  it('errors when every node fails, when no task is visible, and when the token sees no jobs', async () => {
    const down = routes({ [t02]: json('{}', 500), [t03]: json('{}', 500) });
    expect(error(await callTool(pveBackupJobsTool(new ProxmoxClient({ ...cfg, fetch: stubFetch(down) })), {}))).toContain('every node');
    const empty = routes({ [t02]: json('{"data":[]}'), [t03]: json('{"data":[]}') });
    expect(error(await callTool(pveBackupJobsTool(new ProxmoxClient({ ...cfg, fetch: stubFetch(empty) })), {}))).toContain('0 vzdump tasks');
    const none = stubFetch({ '/cluster/backup': json('{"data":[]}') });
    expect(error(await callTool(pveBackupJobsTool(new ProxmoxClient({ ...cfg, fetch: none })), {}))).toContain('lists 0 jobs');
  });
});

describe('get_node_network', () => {
  const cfg = { baseUrl: 'https://192.168.50.10:8006', tokenId: 'lab-agent@pve!audit', tokenSecret: 's3cret', caPem: CA };
  const rows = '{"data":[{"iface":"vmbr0","type":"bridge","active":1,"autostart":1,"cidr":"192.168.50.10/24","gateway":"192.168.50.1","bridge_ports":"eno1"},{"iface":"vmbr1","type":"bridge","active":0}]}';
  it('lists interfaces with the bridge ports and counts what it read', async () => {
    const t = pveNodeNetworkTool(new ProxmoxClient({ ...cfg, fetch: stubFetch({ '/nodes/pve03/network': json(rows) }) }));
    const out = data(await callTool(t, { node: 'pve03' }));
    expect(out.source).toContain('2 interfaces (1 active)');
    expect((out.data.interfaces as Array<{ iface: string; gateway: string; bridgePorts: string }>)[0]).toMatchObject({ iface: 'vmbr0', gateway: '192.168.50.1', bridgePorts: 'eno1' });
  });
  it('errors on an empty list and refuses a node name with a path in it', async () => {
    const empty = pveNodeNetworkTool(new ProxmoxClient({ ...cfg, fetch: stubFetch({ '/nodes/pve03/network': json('{"data":[]}') }) }));
    expect(error(await callTool(empty, { node: 'pve03' }))).toContain('0 interfaces');
    const seen: Array<{ url: string }> = [];
    const guarded = pveNodeNetworkTool(new ProxmoxClient({ ...cfg, fetch: stubFetch({}, seen) }));
    expect(error(await callTool(guarded, { node: '../cluster' }))).toBeTruthy();
    expect(seen).toHaveLength(0); // refused before any request left
  });
});

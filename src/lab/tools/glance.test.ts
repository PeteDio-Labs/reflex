import { beforeAll, describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { encodeRecord, type ReviewRecord } from '../../desk/review-ledger.js';
import type { StagingState } from '../stagingClock.js';
import { GitClone } from './git.js';
import { dayOf, glanceTool, type GlanceConfig } from './glance.js';
import { PlaneClient } from './plane.js';
import { makeTestRepo, type TestRepo } from './testGit.js';
import { callTool, LabToolError, type LabTool, type ToolResult } from './types.js';

// 2026-12-16 04:50 UTC, which is 23:50 on 2026-12-15 in New York.
const NOW = Date.parse('2026-12-16T04:50:00Z');
const DAY = '2026-12-15';

const note = (status: string, closed: string, title: string) => `---\ntype: thread\nstatus: ${status}\nopened: 2026-12-14\nclosed: ${closed}\n---\n# ${title}\n\nstatus: not a field\n`;

function overview(sections: Record<string, unknown> | Error): LabTool {
  return {
    name: 'get_overview',
    description: 't',
    input: z.object({}),
    async run() {
      if (sections instanceof Error) throw sections;
      return { source: 's', data: { sections } };
    },
  };
}
const UP = {
  monitors: { ok: true, read: 12, notUp: [] },
  guests: { ok: true, read: 21, notRunning: [{ vmid: 249, name: 'staging', node: 'pve03', status: 'stopped' }] },
  desk: { ok: true, stalled: false, lastPollError: null },
  services: { ok: true, read: 2, notActive: [] },
};

const TRACKER = {
  ok: true,
  updated: '2026-12-16T04:40:45Z',
  unread: false,
  coverage: 'Read taps in 11/11 repos and 37 open PRs in 11/11 repos.',
  taps: [{ repo: 'petedio-iac', name: 'lab-action', url: 'https://github.com/x/runs/1', since: '2026-12-15T20:50:00Z' }],
  tapCount: 1,
  pedro: [{ repo: 'pdlabs-portfolio', number: 135, title: 'Show last updated', url: 'https://github.com/x/pull/135', why: 'trust-boundary paths', updated: '2026-12-15T14:26:04Z' }],
  pedroCount: 1,
  openByOwner: { pedro: 1, reviewer: 36 },
  mergedToday: { date: DAY, zone: 'America/New_York', count: 6, reposRead: 11, reposTotal: 11, complete: true },
};

const fetchOf = (body: unknown, status = 200, seen: RequestInit[] = []): typeof fetch =>
  (async (_url: string | URL | Request, init?: RequestInit) => {
    seen.push(init ?? {});
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  }) as typeof fetch;

const STAGING_UP: StagingState = { state: 'up', uptimeSec: 5 * 3600 + 60, shutsDownInSec: 0, checkedAt: '2026-12-16T04:49:00Z' };

function data(r: ToolResult) {
  if (!r.ok) throw new Error(`expected success, got: ${r.error}`);
  return JSON.parse(r.text) as { source: string; data: { allSectionsRead: boolean; day: string; headline: { tone: string; text: string; url: string | null }; sections: Record<string, Record<string, unknown>> } };
}

describe('get_glance', () => {
  let repo: TestRepo;
  let vault: GitClone;
  beforeAll(async () => {
    repo = await makeTestRepo();
    await repo.commit(
      {
        'Claude/threads/thread-a.md': note('open', '', 'Build the widget'),
        'Claude/threads/thread-b.md': note('done', DAY, 'Ship the kit: glance'),
        'Claude/threads/thread-c.md': note('done', '2026-12-10', 'Old work'),
        'Claude/threads/thread-d.md': note('dropped', DAY, 'Dropped'),
      },
      'notes',
    );
    vault = new GitClone('petedio-vault', repo.clone);
  });

  const cfg = (over: Partial<GlanceConfig> = {}): GlanceConfig => ({
    overview: overview(UP),
    ignoreVmids: [249],
    tracker: { url: 'http://127.0.0.1:3015/v1/tracker', token: 'ask', fetch: fetchOf(TRACKER) },
    vault,
    staging: () => STAGING_UP,
    jobs: { plane: { createdTimes: async () => ['2026-12-16T03:00:00Z', '2026-12-16T04:59:00Z', '2026-12-15T04:00:00Z'] }, identifier: 'JOBS' },
    now: () => NOW,
    ...over,
  });
  const run = async (over: Partial<GlanceConfig> = {}) => callTool(glanceTool(cfg(over)), {});

  it('adds a reviews section when the ledger is set, and counts only today', async () => {
    const rec = (o: Partial<ReviewRecord>) => encodeRecord({ repo: 'reflex', pr: 7, sha: 'abcdef1', by: 'codex', type: 'R2', state: 'done', verdict: 'no-blocking', ...o });
    const entries = [
      { id: '1', at: '2026-12-16T03:00:00Z', who: 'codex', text: rec({}), tags: ['review'] },
      { id: '2', at: '2026-12-16T03:30:00Z', who: 'codex', text: rec({ pr: 8, state: 'rate_limited', verdict: undefined }), tags: ['review'] },
      { id: '2b', at: '2026-12-16T02:50:00Z', who: 'codex', text: rec({ state: 'queued' }), tags: ['review'] },
      { id: '3', at: '2026-12-10T03:00:00Z', who: 'codex', text: rec({ pr: 9 }), tags: ['review'] },
    ];
    const hip = { baseUrl: 'http://h:8530', token: 't', fetch: fetchOf({ entries, examined: 3 }) };
    const out = data(await run({ reviews: hip }));
    expect(out.source).toBe(`7 of 7 sections read; day ${DAY} America/New_York`);
    expect(out.data.sections.reviews).toMatchObject({ ok: true, today: 2, done: 1, rateLimited: 1, failed: 0, incomplete: false });
  });

  it('shows a failed review ledger read as unread, not as zero', async () => {
    const hip = { baseUrl: 'http://h:8530', token: 't', fetch: fetchOf({}, 500) };
    const out = data(await run({ reviews: hip }));
    expect(out.data.sections.reviews).toMatchObject({ ok: false });
    expect(out.source).toContain('unread: reviews');
  });

  it('takes the day in New York, not UTC', () => {
    expect(dayOf(NOW)).toBe(DAY);
  });

  it('reads five sections and leads with the tap when nothing is down', async () => {
    const seen: RequestInit[] = [];
    const out = data(await run({ tracker: { url: 'http://x/v1/tracker', token: 'ask', fetch: fetchOf(TRACKER, 200, seen) } }));
    expect(out.source).toBe(`6 of 6 sections read; day ${DAY} America/New_York`);
    expect(out.data.allSectionsRead).toBe(true);
    expect(out.data.headline).toEqual({ tone: 'act', text: 'A tap waits on you: petedio-iac: lab-action, 8h', url: 'https://github.com/x/runs/1' });
    const s = out.data.sections;
    // The staging box is stopped on purpose, so it is not a thing that is down.
    expect(s.lab).toMatchObject({ ok: true, downCount: 0, down: [], unread: [], read: { monitors: 12, guests: 21, units: 2 } });
    expect(s.needsMe).toMatchObject({ ok: true, tapCount: 1, prCount: 1, openPrs: 37, incomplete: false });
    expect(s.merged).toMatchObject({ ok: true, count: 6, complete: true });
    expect(s.threads).toMatchObject({ ok: true, read: 4, open: 1, doneToday: 1, lastDone: ['Ship the kit: glance'], stale: false });
    expect(s.staging).toMatchObject({ ok: true, state: 'up', upHours: 5 });
    // 04:00 UTC on Dec 15 is still Dec 14 in New York, so two of the three count.
    expect(s.jobs).toEqual({ ok: true, addedToday: 2, read: 3, project: 'JOBS' });
    // One GET, with the ask bearer, and no redirect that could carry it elsewhere.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'GET', redirect: 'error', headers: { authorization: 'Bearer ask' } });
  });

  it('leads with what is down, ahead of a tap', async () => {
    const down = { ...UP, monitors: { ok: true, read: 12, notUp: [{ name: 'vault', status: 'down' }] }, services: { ok: true, read: 2, notActive: [{ unit: 'pete-bot.service', active: 'failed', sub: 'failed' }] } };
    const out = data(await run({ overview: overview(down) }));
    expect(out.data.headline).toMatchObject({ tone: 'bad', text: '2 things are down: vault is down' });
    expect(out.data.sections.lab).toMatchObject({ downCount: 2 });
  });

  it('says all clear only when the lab and the tracker were both read in full', async () => {
    const quiet = { ...TRACKER, taps: [], tapCount: 0, pedro: [], pedroCount: 0 };
    expect(data(await run({ tracker: { url: 'u://x', token: 'ask', fetch: fetchOf(quiet) } })).data.headline.tone).toBe('ok');
    // The tracker marked its own list incomplete.
    const unread = data(await run({ tracker: { url: 'u://x', token: 'ask', fetch: fetchOf({ ...quiet, unread: true }) } }));
    expect(unread.data.headline).toMatchObject({ tone: 'unknown', text: 'Could not read what waits on you.' });
    // The tracker file is an hour old.
    const stale = data(await run({ tracker: { url: 'u://x', token: 'ask', fetch: fetchOf({ ...quiet, updated: '2026-12-16T03:40:00Z' }) } }));
    expect(stale.data.sections.needsMe).toMatchObject({ ok: true, incomplete: true });
    expect(stale.data.headline.tone).toBe('unknown');
    // One overview section could not be read.
    const partial = data(await run({ overview: overview({ ...UP, monitors: { ok: false, error: 'kuma down' } }), tracker: { url: 'u://x', token: 'ask', fetch: fetchOf(quiet) } }));
    expect(partial.data.sections.lab).toMatchObject({ ok: true, unread: ['monitors'] });
    expect(partial.data.headline).toMatchObject({ tone: 'unknown', text: 'Could not read the lab.' });
  });

  it('reports a failed tracker read as two unread sections, not as zero', async () => {
    const out = data(await run({ tracker: { url: 'u://x', token: 'ask', fetch: fetchOf({ error: 'desk_off', detail: 'the merge desk is off' }, 503) } }));
    expect(out.source).toContain('4 of 6 sections read (unread: needsMe, merged)');
    expect(out.data.allSectionsRead).toBe(false);
    expect(out.data.sections.needsMe).toEqual({ ok: false, error: 'Reflex tracker answered HTTP 503: the merge desk is off' });
    expect(out.data.headline.tone).toBe('unknown');
    const none = data(await run({ tracker: null }));
    expect(String(none.data.sections.needsMe!.error)).toContain('LAB_ASK_TOKEN is not set');
  });

  it('refuses a merged count for another day, or a tracker file without one', async () => {
    const old = data(await run({ tracker: { url: 'u://x', token: 'ask', fetch: fetchOf({ ...TRACKER, mergedToday: { ...TRACKER.mergedToday, date: '2026-12-14' } }) } }));
    expect(old.data.sections.merged).toEqual({ ok: false, error: `the tracker's merged count is for 2026-12-14, not ${DAY}` });
    const none = data(await run({ tracker: { url: 'u://x', token: 'ask', fetch: fetchOf({ ...TRACKER, mergedToday: null }) } }));
    expect(none.data.sections.merged).toEqual({ ok: false, error: 'the tracker file carries no merged count' });
    expect(none.data.sections.needsMe!.ok).toBe(true);
  });

  it('reports an unread staging clock and a body that is not the tracker shape', async () => {
    const out = data(await run({ staging: () => null, tracker: { url: 'u://x', token: 'ask', fetch: fetchOf({ ok: true }) } }));
    expect(out.data.sections.staging).toEqual({ ok: false, error: 'the staging clock has not read Proxmox yet' });
    expect(String(out.data.sections.needsMe!.error)).toContain("not the tracker's shape");
    const unknown = data(await run({ staging: () => ({ state: 'unknown', checkedAt: 'x', detail: 'Proxmox did not answer' }) }));
    expect(unknown.data.sections.staging).toEqual({ ok: false, error: 'Proxmox did not answer' });
  });

  it('throws when every source failed', async () => {
    const empty = await makeTestRepo();
    const r = await callTool(
      glanceTool(cfg({ overview: overview(new LabToolError('every source failed')), tracker: null, vault: new GitClone('petedio-vault', empty.clone), staging: () => null, jobs: null })),
      {},
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('every source failed');
  });
});

describe('get_glance jobs', () => {
  it('reports a failed Plane read as unread and reads Plane once in ten minutes', async () => {
    const repo = await makeTestRepo();
    await repo.commit({ 'Claude/threads/t.md': note('open', '', 'T') }, 'n');
    let reads = 0;
    let clock = NOW;
    let fail = true;
    const tool = glanceTool({
      overview: overview(UP), ignoreVmids: [249], tracker: null, vault: new GitClone('petedio-vault', repo.clone), staging: () => STAGING_UP, now: () => clock,
      jobs: { identifier: 'JOBS', plane: { createdTimes: async () => { reads += 1; if (fail) throw new LabToolError('Project JOBS is not readable here'); return ['2026-12-16T03:00:00Z']; } } },
    });
    expect(data(await callTool(tool, {})).data.sections.jobs).toEqual({ ok: false, error: 'Project JOBS is not readable here' });
    fail = false;
    // The failure is kept for a minute, so Plane is not asked again at once.
    expect(data(await callTool(tool, {})).data.sections.jobs!.ok).toBe(false);
    expect(reads).toBe(1);
    clock += 61_000;
    // Calls that arrive together share one read.
    const both = await Promise.all([callTool(tool, {}), callTool(tool, {})]);
    expect(data(both[0]!).data.sections.jobs).toMatchObject({ ok: true, addedToday: 1 });
    expect(data(both[1]!).data.sections.jobs).toMatchObject({ ok: true, addedToday: 1 });
    expect(reads).toBe(2);
    clock += 11 * 60_000;
    await callTool(tool, {});
    expect(reads).toBe(3);
  });
});

describe('GitClone.grep', () => {
  it('returns path and text, an empty list for no match, and throws for a missing directory', async () => {
    const repo = await makeTestRepo();
    await repo.commit({ 'd/a: b.md': 'status: open\nbody\n' }, 'x');
    const clone = new GitClone('t', repo.clone);
    await clone.refresh();
    expect(await clone.grep('^status: ', 'd')).toEqual([{ path: 'd/a: b.md', text: 'status: open' }]);
    expect(await clone.grep('^nothing', 'd')).toEqual([]);
    await expect(clone.grep('^status: ', 'gone')).rejects.toThrow();
  });
});

describe('PlaneClient.createdTimes', () => {
  const client = (pages: unknown[], seen: string[] = []) =>
    new PlaneClient({
      baseUrl: 'http://plane.test',
      workspace: 'w',
      identifiers: ['JOBS'],
      token: 't',
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        seen.push(`${init?.method} ${url}`);
        if (url.includes('/projects/?')) return new Response(JSON.stringify({ results: [{ id: 'p1', identifier: 'JOBS', name: 'Jobs' }, { id: 'p2', identifier: 'PET', name: 'PeteDio' }] }));
        return new Response(JSON.stringify(pages[url.includes('cursor=c2') ? 1 : 0]));
      }) as typeof fetch,
    });

  it('follows the cursor, returns times only and makes GET calls alone', async () => {
    const seen: string[] = [];
    const c = client(
      [
        { results: [{ created_at: '2026-12-16T03:00:00Z', name: 'secret title' }], total_results: 2, next_page_results: true, next_cursor: 'c2' },
        { results: [{ created_at: '2026-12-15T03:00:00Z' }], total_results: 2, next_page_results: false },
      ],
      seen,
    );
    expect(await c.createdTimes('JOBS')).toEqual(['2026-12-16T03:00:00Z', '2026-12-15T03:00:00Z']);
    expect(seen.every((s) => s.startsWith('GET '))).toBe(true);
    expect(seen.filter((s) => s.includes('/projects/p1/work-items/'))).toHaveLength(2);
  });

  it('throws on a total that disagrees, a missing cursor, an item with no time, and a project off its list', async () => {
    await expect(client([{ results: [{ created_at: '2026-12-16T03:00:00Z' }], total_results: 5, next_page_results: false }]).createdTimes('JOBS')).rejects.toThrow('Plane reports 5');
    await expect(client([{ results: [], next_page_results: true }]).createdTimes('JOBS')).rejects.toThrow('gave no cursor');
    await expect(client([{ results: [{ name: 'x' }], next_page_results: false }]).createdTimes('JOBS')).rejects.toThrow('no readable created_at');
    await expect(client([{ nope: true }]).createdTimes('JOBS')).rejects.toThrow('no results');
    await expect(client([]).createdTimes('PET')).rejects.toThrow('not readable here');
  });
});

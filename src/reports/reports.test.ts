import { describe, it, expect } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadReportSettings, type ReportSettings } from './settings.js';
import { dueReports, localTime } from './schedule.js';
import { PlaneClient, type CycleRead } from './plane.js';
import { collectRepo, petKeys, type GithubReads, type OpenPr, type RepoRead } from './collect.js';
import { buildMorning, actionFor, nextMonday, cycleBlock, rolloverBlock } from './morning.js';
import { buildAudit } from './audit.js';
import { buildSweep, mergedOverCodex } from './sweep.js';
import { ReportRunner, chunk } from './runner.js';
import { gapBlock, summarizeReads, type Snapshot } from './snapshot.js';
import type { PlaneItem, PlaneRead } from './plane.js';
import type { ClosedPr } from './collect.js';

const PEM = '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----';
const env = {
  REPORTS_MODE: 'on',
  REPORT_REPOS: 'petedio-iac,pete-bot',
  DESK_APP_ID: '123',
  DESK_INSTALLATION_ID: '456',
  DESK_APP_KEY_PATH: '/k.pem',
  REPORT_STATE_PATH: '/tmp/x.json',
};
const readKey = () => PEM;

describe('loadReportSettings', () => {
  it('is off when REPORTS_MODE is empty', () => {
    expect(loadReportSettings({}, readKey).state).toBe('off');
  });
  it('refuses to run without a state path, so a restart cannot repeat or lose a report', () => {
    const s = loadReportSettings({ ...env, REPORT_STATE_PATH: '' }, readKey);
    expect(s).toMatchObject({ state: 'misconfigured' });
  });
  it('refuses an unknown report name and an unreadable key', () => {
    expect(loadReportSettings({ ...env, REPORTS_ENABLED: 'morning,nightly' }, readKey).state).toBe('misconfigured');
    expect(loadReportSettings(env, () => { throw new Error('ENOENT'); }).state).toBe('misconfigured');
  });
  it('leaves Plane null without a key and fills the defaults with one', () => {
    const a = loadReportSettings(env, readKey);
    expect(a.state === 'ready' && a.settings.plane).toBeNull();
    const b = loadReportSettings({ ...env, PLANE_API_KEY: 'k' }, readKey);
    expect(b.state === 'ready' && b.settings.plane?.workspace).toBe('petedio');
  });
});

describe('schedule', () => {
  const all = new Set(['morning', 'audit', 'sweep'] as const);
  it('computes Eastern time across daylight saving', () => {
    expect(localTime(new Date('2026-10-20T11:52:00Z'))).toMatchObject({ date: '2026-10-20', weekday: 2, minutes: 7 * 60 + 52 });
    expect(localTime(new Date('2026-12-01T12:52:00Z')).minutes).toBe(7 * 60 + 52);
  });
  it('sends the morning queue on a Monday from 07:52 and not before', () => {
    expect(dueReports(new Date('2026-10-26T11:51:00Z'), {}, all)).toEqual([]);
    expect(dueReports(new Date('2026-10-26T11:52:00Z'), {}, all)).toEqual(['morning']);
  });
  it('catches up inside the grace window and gives up after it', () => {
    const morning = new Set(['morning'] as const);
    expect(dueReports(new Date('2026-10-26T13:30:00Z'), {}, morning)).toEqual(['morning']);
    expect(dueReports(new Date('2026-10-26T15:00:00Z'), {}, morning)).toEqual([]);
  });
  it('sends once per local date', () => {
    expect(dueReports(new Date('2026-10-26T11:53:00Z'), { morning: '2026-10-26' }, all)).toEqual([]);
  });
  it('runs the morning queue on Monday and Friday, the audit on Monday, and nothing from Tuesday to Thursday', () => {
    expect(dueReports(new Date('2026-10-26T12:50:00Z'), {}, all).sort()).toEqual(['audit', 'morning']);
    expect(dueReports(new Date('2026-10-23T12:50:00Z'), {}, all)).toEqual(['morning']);
    for (const day of ['20', '21', '22']) {
      expect(dueReports(new Date(`2026-10-${day}T12:50:00Z`), {}, all)).toEqual([]);
      expect(dueReports(new Date(`2026-10-${day}T22:50:00Z`), {}, all)).toEqual([]);
    }
    expect(dueReports(new Date('2026-10-24T12:00:00Z'), {}, all)).toEqual([]);
  });
  it('runs the sweep on Friday and Sunday evenings only', () => {
    for (const [day, due] of [['23', true], ['24', false], ['25', true], ['26', false], ['21', false]] as const) {
      expect(dueReports(new Date(`2026-10-${day}T22:50:00Z`), {}, all)).toEqual(due ? ['sweep'] : []);
    }
  });
});

function planeFetch(pages: unknown[]): typeof fetch {
  let i = 0;
  return (async (url: string | URL | Request) => {
    const u = String(url);
    if (u.includes('/states/')) return Response.json({ results: [{ id: 's1', name: 'In Review', group: 'started' }, { id: 's2', name: 'Done', group: 'completed' }] });
    if (u.includes('/labels/')) return Response.json({ results: [{ id: 'l1', name: 'cloud' }] });
    return Response.json(pages[Math.min(i++, pages.length - 1)]);
  }) as typeof fetch;
}
const rawItem = (n: number, extra = {}) => ({ id: `i${n}`, sequence_id: n, name: `Item ${n}`, state: 's1', labels: ['l1'], parent: 'p', updated_at: '2026-10-19T00:00:00Z', ...extra });
const plane = { baseUrl: 'http://plane', workspace: 'w', projectId: 'p', apiKey: 'k' };

describe('PlaneClient', () => {
  it('follows the cursor and resolves state and label names', async () => {
    const c = new PlaneClient(plane, planeFetch([
      { results: [rawItem(1)], next_page_results: true, next_cursor: 'c2', total_count: 2 },
      { results: [rawItem(2)], next_page_results: false, total_count: 2 },
    ]));
    const r = await c.read();
    expect(r.ok && r.items.map((i) => [i.seq, i.stateName, i.labels])).toEqual([[1, 'In Review', ['cloud']], [2, 'In Review', ['cloud']]]);
  });
  it('refuses a partial list', async () => {
    const c = new PlaneClient(plane, planeFetch([{ results: [rawItem(1)], next_page_results: false, total_count: 5 }]));
    const r = await c.read();
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain('partial');
  });
  it('treats an empty board and an HTTP error as failures, not as a clean board', async () => {
    expect((await new PlaneClient(plane, planeFetch([{ results: [], next_page_results: false }])).read()).ok).toBe(false);
    const down = (async () => new Response('nope', { status: 502 })) as unknown as typeof fetch;
    const r = await new PlaneClient(plane, down).read();
    expect(!r.ok && r.error).toContain('502');
  });
});

describe('petKeys', () => {
  it('reads titles and branch names', () => {
    expect(petKeys('PET-701: add reports (#3)', 'pet-701-routines')).toEqual([701]);
    expect(petKeys('no key here', 'claude/project-thread-x')).toEqual([]);
  });
});

function fakeGh(over: Partial<GithubReads> & { open?: unknown[]; closed?: unknown[] } = {}): GithubReads {
  return {
    async get<T>(_what: string, path: string): Promise<T> {
      if (path.includes('state=open')) return (over.open ?? []) as T;
      return (over.closed ?? []) as T;
    },
    getPull: over.getPull ?? (async () => ({ mergeable: true }) as never),
    listReviews: over.listReviews ?? (async () => []),
    checks: over.checks ?? (async () => ({ total: 1, passed: 1, pending: [], failed: [], skipped: [] })),
  };
}
const rawPr = (n: number, extra = {}) => ({ number: n, title: `PET-${n}: thing`, html_url: `https://x/${n}`, user: { login: 'u' }, head: { sha: 'a'.repeat(40), ref: `pet-${n}-x` }, updated_at: '2026-10-19T00:00:00Z', ...extra });

describe('collectRepo', () => {
  it('reports a repo that errors as not read, never as empty', async () => {
    const gh = fakeGh();
    gh.get = async () => { throw new Error('HTTP 404'); };
    const r = await collectRepo(gh, 'o', 'r', new Date());
    expect(r).toMatchObject({ ok: false });
  });
  it('records a failed check read as a gap on that PR only', async () => {
    const r = await collectRepo(fakeGh({ open: [rawPr(1), rawPr(2)], checks: async (_r, sha) => { if (sha) throw new Error('boom'); throw new Error(); } }), 'o', 'r', new Date());
    expect(r.ok && r.open[0]!.gaps[0]).toContain('checks');
    expect(r.ok && r.open[0]!.checks).toBeNull();
  });
});

const AT = new Date('2026-10-26T11:52:00Z');
const pr = (over: Partial<OpenPr> = {}): OpenPr => ({
  repo: 'petedio-iac', number: 460, title: 'PET-670 x', url: 'https://x/460', draft: false, author: 'u', headSha: 'b'.repeat(40), headRef: 'pet-670-x',
  updatedAt: '2026-10-19T00:00:00Z', mergeable: true, petKeys: [670], checks: { total: 2, passed: 2, pending: [], failed: [], skipped: [] }, codex: [], gaps: [], ...over,
});
const item = (seq: number, over: Partial<PlaneItem> = {}): PlaneItem => ({ id: `i${seq}`, seq, name: `Item ${seq}`, stateName: 'In Review', stateGroup: 'started', labels: ['cloud'], parent: 'p', targetDate: null, updatedAt: '2026-10-19T00:00:00Z', priority: 'none', ...over });
const planeOk = (items: PlaneItem[]): PlaneRead => ({ ok: true, items, states: 5, labels: 5 });
const repoOk = (open: OpenPr[], closed: ClosedPr[] = []): RepoRead => ({ repo: 'petedio-iac', ok: true, open, closed, closedRead: closed.length });
const snap = (repos: RepoRead[], plane: PlaneRead): Snapshot => ({ at: AT, repos, plane });
const cx = (verdict: 'changes-requested' | 'escalate' | 'no-blocking', commitId: string, submittedAt = '2026-10-19T10:00:00Z') => ({ verdict, commitId, url: '', submittedAt });

describe('actionFor', () => {
  it('ranks a conflict before CI and Codex', () => {
    expect(actionFor(pr({ mergeable: false })).action).toBe('conflict');
  });
  it('calls a PR ready only when Codex is clean on this head', () => {
    const head = 'b'.repeat(40);
    expect(actionFor(pr({ codex: [cx('no-blocking', head)] })).action).toBe('ready');
    expect(actionFor(pr({ codex: [cx('no-blocking', 'c'.repeat(40))] })).action).toBe('waiting-codex');
    expect(actionFor(pr({ codex: [cx('escalate', head)] })).action).toBe('escalated');
  });
});

describe('buildMorning', () => {
  it('returns null when nothing needs Pedro, however many PRs are open', () => {
    expect(buildMorning(snap([repoOk([pr()])], planeOk([item(670)])), new Map())).toBeNull();
  });
  it('lists a Codex-escalated PR and nothing else about PRs', () => {
    const head = pr().headSha;
    const out = buildMorning(snap([repoOk([pr({ codex: [cx('escalate', head)] }), pr({ number: 461, mergeable: false })])], planeOk([item(670)])), new Map())!;
    expect(out).toContain('Codex escalated to you (1)');
    expect(out).toContain('iac#460');
    expect(out).not.toContain('iac#461');
    expect(out).not.toContain('INCOMPLETE');
  });
  it('lists a Codex-escalated PR even when it has a merge conflict, and names an unread repo beside it', () => {
    const head = pr().headSha;
    const out = buildMorning(snap([repoOk([pr({ codex: [cx('escalate', head)], mergeable: false })]), { repo: 'petedio-vault', ok: false, error: 'HTTP 404' }], planeOk([item(670)])), new Map())!;
    expect(out).toContain('iac#460');
    expect(out).toContain('petedio-vault not read: HTTP 404');
  });
  it('says INCOMPLETE when Plane could not be read, since needs-pedro items are then unknown', () => {
    const out = buildMorning(snap([repoOk([])], { ok: false, error: 'HTTP 502' } as never), new Map())!;
    expect(out).toContain('INCOMPLETE');
    expect(out).toContain('Plane not read');
  });
  it('stays quiet when one repo is unread but Plane and the other repos are clean', () => {
    expect(buildMorning(snap([repoOk([]), { repo: 'petedio-vault', ok: false, error: 'HTTP 404' }], planeOk([item(1)])), new Map())).toBeNull();
  });
  it('says INCOMPLETE when no repo was read', () => {
    const out = buildMorning(snap([{ repo: 'petedio-vault', ok: false, error: 'HTTP 404' }], planeOk([item(1)])), new Map())!;
    expect(out).toContain('INCOMPLETE');
    expect(out).toContain('no repo was read');
  });
  it('shows the newest comment on a needs-pedro item without interpreting it', () => {
    const out = buildMorning(snap([repoOk([])], planeOk([item(5, { labels: ['needs-pedro'] })])), new Map([[5, { at: '2026-10-19T01:00:00Z', text: 'Decide X' }]]))!;
    expect(out).toContain('2026-10-19: Decide X');
  });
});

describe('cycle view', () => {
  const cyc = (name: string, start: string, end: string, itemIds: string[] | null = null) => ({ id: name, name, start, end, itemIds });
  const items = [
    item(1, { labels: ['needs-pedro'], stateName: 'Todo', stateGroup: 'unstarted' }),
    item(2, { labels: ['mac'], stateName: 'Done', stateGroup: 'completed' }),
    item(3, { labels: ['cloud'], stateName: 'In Progress' }),
    item(4, { labels: [], stateName: 'Todo', stateGroup: 'unstarted' }),
    item(5, { labels: ['lan'], stateName: 'Todo', stateGroup: 'unstarted' }),
  ];
  const cycles: CycleRead = {
    ok: true, dated: 2, undated: 0, upcoming: [],
    current: cyc('Week of 2026-10-26', '2026-10-26', '2026-11-01', ['i1', 'i2', 'i3', 'i4', 'gone']),
    previous: cyc('Week of 2026-10-19', '2026-10-19', '2026-10-25', ['i5', 'i2']),
    next: null,
  };
  // The cycle and rollover blocks left the Discord report (it posts only what needs Pedro); the dashboard still builds them.
  const cycleText = (s: Snapshot): string => { const { line, gaps } = summarizeReads(s); return [line, ...cycleBlock(s), ...rolloverBlock(s), ...gapBlock(gaps)].join('\n'); };
  const withCycles = (c: CycleRead | undefined, at = AT): Snapshot => ({ ...snap([repoOk([])], planeOk(items)), at, cycles: c });

  it('splits the cycle into Pedro, AI and unlabelled items and names the ones it cannot find', () => {
    const out = cycleText(withCycles(cycles));
    expect(out).toContain('**Cycle: Week of 2026-10-26**');
    expect(out).toContain('Pedro (lan, mac, needs-pedro): 2 · 1 done · 1 open');
    expect(out).toContain('AI (cloud): 1 · 0 done · 1 open');
    expect(out).toContain('No routing label: 1');
    expect(out).toContain('1 cycle items are not on the board read');
  });
  it('lists the rollover on Monday, with what is left open and a missing next cycle', () => {
    const out = cycleText(withCycles(cycles));
    expect(out).toContain('Cycle rollover (Monday)');
    expect(out).toContain('2 items, 1 still open');
    expect(out).toContain('PET-5');
    expect(out).toContain('Create `Week of 2026-11-02`');
    expect(nextMonday('2026-12-28')).toBe('2027-01-04');
  });
  it('shows no rollover on a Friday and says so when no cycle covers today', () => {
    const fri = new Date('2026-10-30T11:52:00Z');
    expect(cycleText(withCycles(cycles, fri))).not.toContain('rollover');
    expect(cycleText(withCycles({ ...cycles, current: null } as CycleRead))).toContain('no cycle covers 2026-10-26');
  });
  it('reports a gap when cycles could not be read', () => {
    const out = cycleText(withCycles({ ok: false, error: 'HTTP 404' }));
    expect(out).toContain('Cycles not read: HTTP 404');
  });
  it('says what the cycle read examined and does not drop a cycle row with only a join id', async () => {
    const out = cycleText(withCycles({ ...cycles, previous: cyc('Week of 2026-10-19', '2026-10-19', '2026-10-25', ['i5', 'i2', 'gone2']) } as CycleRead));
    expect(out).toContain('2 dated cycles (current 5 items, previous 3 items)');
    expect(out).toContain('items of that cycle are not on the board read');
    const fetchImpl = (async (url: string | URL | Request) => String(url).includes('/cycle-issues/')
      ? Response.json({ results: [{ id: 'join-row' }], next_page_results: false })
      : Response.json({ results: [{ id: 'cur', name: 'W', start_date: '2026-10-26', end_date: '2026-11-01' }], next_page_results: false })) as typeof fetch;
    expect((await new PlaneClient(plane, fetchImpl).cycles('2026-10-26')).ok).toBe(false);
  });
  it('does not claim the next cycle is missing when one starts on another day, and leaves no dangling dot', () => {
    const out = cycleText(withCycles({ ...cycles, next: cyc('Week of 2026-11-03', '2026-11-03', '2026-11-09'), upcoming: [cyc('Week of 2026-11-03', '2026-11-03', '2026-11-09')] } as CycleRead));
    expect(out).toContain("Could not match next week's cycle");
    expect(out).not.toContain('does not exist');
    expect(out).not.toMatch(/ · \n/);
  });
  it('finds next week among all future cycles and shows an item with only a non-routing label without a dangling dot', () => {
    const later = cyc('Week of 2026-11-09', '2026-11-09', '2026-11-15');
    const want = cyc('Week of 2026-11-02', '2026-11-02', '2026-11-08');
    const snapBug: Snapshot = { ...withCycles({ ...cycles, next: want, upcoming: [later, want] } as CycleRead), plane: planeOk([...items, item(6, { labels: ['bug'], stateName: 'Todo', stateGroup: 'unstarted' })]) };
    const out = cycleText({ ...snapBug, cycles: { ...cycles, current: { ...cycles.current!, itemIds: ['i1', 'i6'] }, next: want, upcoming: [later, want] } as CycleRead });
    expect(out).toContain("Next week's cycle exists: Week of 2026-11-02");
    expect(out).toMatch(/Item 6 · Todo\n/);
  });
  it('reads the live cycle date strings as the cycle days and accepts work-item-shaped rows', async () => {
    const fetchImpl = (async (url: string | URL | Request) => String(url).includes('/cycle-issues/')
      ? Response.json({ results: [{ id: 'i7', sequence_id: 7 }], next_page_results: false })
      : Response.json({ results: [{ id: 'nxt', name: 'Week of 2026-11-02', start_date: '2026-11-02T00:00:01Z', end_date: '2026-11-08T23:59:00Z' }], next_page_results: false })) as typeof fetch;
    const r = await new PlaneClient(plane, fetchImpl).cycles('2026-11-03');
    expect(r.ok && [r.current?.start, r.current?.end, r.current?.itemIds]).toEqual(['2026-11-02', '2026-11-08', ['i7']]);
  });
  it('reads cycles and their items from Plane', async () => {
    const fetchImpl = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes('/cycle-issues/')) return Response.json({ results: [{ issue: u.includes('/cur/') ? 'i1' : 'i2' }], next_page_results: false });
      return Response.json({ results: [
        { id: 'cur', name: 'Week of 2026-10-26', start_date: '2026-10-26T04:00:00Z', end_date: '2026-11-01T04:00:00Z' },
        { id: 'old', name: 'Week of 2026-10-19', start_date: '2026-10-19', end_date: '2026-10-25' },
        { id: 'nxt', name: 'Week of 2026-11-02', start_date: '2026-11-02', end_date: '2026-11-08' },
      ], next_page_results: false });
    }) as typeof fetch;
    const r = await new PlaneClient(plane, fetchImpl).cycles('2026-10-26');
    expect(r.ok && [r.current?.id, r.previous?.id, r.next?.id, r.current?.itemIds, r.previous?.itemIds]).toEqual(['cur', 'old', 'nxt', ['i1'], ['i2']]);
    const down = (async () => new Response('x', { status: 500 })) as unknown as typeof fetch;
    expect((await new PlaneClient(plane, down).cycles('2026-10-26')).ok).toBe(false);
  });
});

describe('buildAudit', () => {
  const merged: ClosedPr = { repo: 'petedio-iac', number: 9, title: 'PET-8: y', url: 'https://x/9', headSha: 'd'.repeat(40), headRef: 'pet-8-y', closedAt: '2026-10-18T00:00:00Z', mergedAt: '2026-10-18T00:00:00Z', author: 'petedillo', petKeys: [8], codex: null };
  it('finds an open PR on a Todo item, a merged PR on an open item, and an In Review item with no PR', () => {
    const out = buildAudit(snap([repoOk([pr()], [merged])], planeOk([item(670, { stateName: 'Todo', stateGroup: 'unstarted' }), item(8), item(30)])), null);
    expect(out).toMatch(/move to In Review \(1\)[\s\S]*PET-670/);
    expect(out).toMatch(/not Done: move to Done or In Progress \(1\)[\s\S]*PET-8/);
    expect(out).toMatch(/In Review with no open PR[^\n]*\(1\)[\s\S]*PET-30/);
  });
  it('leaves a -part- merge alone, since it keeps the item open', () => {
    const part = { ...merged, headRef: 'pet-8-part-1' };
    const out = buildAudit(snap([repoOk([], [part])], planeOk([item(8)])), null);
    expect(out).toMatch(/not Done: move to Done or In Progress \(0\)/);
  });
  it('refuses to audit when Plane was not read', () => {
    const out = buildAudit(snap([repoOk([])], { ok: false, error: 'HTTP 502' }), null);
    expect(out).toContain('INCOMPLETE');
    expect(out).toContain('Nothing below this line was checked');
  });
  it('says the vault was not read when no path is set', () => {
    expect(buildAudit(snap([repoOk([])], planeOk([item(1)])), null)).toContain('REPORT_VAULT_PATH');
  });
});

describe('buildSweep', () => {
  it('flags a conflict, red CI and an idle PR, and says threads were not read', () => {
    const red = pr({ number: 5, checks: { total: 1, passed: 0, pending: [], failed: ['validate (failure)'], skipped: [] } });
    const idle = pr({ number: 6, updatedAt: '2026-10-10T00:00:00Z' });
    const out = buildSweep(snap([repoOk([pr({ mergeable: false }), red, idle])], planeOk([item(1)])), 3);
    expect(out).toMatch(/merge conflict \(1\)/);
    expect(out).toMatch(/red CI \(1\)[\s\S]*validate/);
    expect(out).toMatch(/idle 3 days or more \(\d\)/);
    expect(out).toContain('Threads: not read');
  });
  it('flags an In Review item idle for 3 days or more, and only those', () => {
    const at = new Date('2026-10-24T12:00:00Z');
    const stale = item(7, { updatedAt: '2026-10-20T00:00:00Z' });
    const fresh = item(8, { updatedAt: '2026-10-24T00:00:00Z' });
    const out = buildSweep({ ...snap([repoOk([])], planeOk([stale, fresh])), at }, 3);
    expect(out).toMatch(/In Review with no update for 3 days or more \(1\)[\s\S]*PET-7/);
    expect(out).not.toMatch(/In Review with no update for 3 days or more \(1\)[\s\S]*PET-8\b[\s\S]*In Progress/);
  });
  it('detects a merge over a Codex "Changes requested", at the head or arriving later', () => {
    const base: ClosedPr = { repo: 'petedio-iac', number: 1, title: 't', url: 'u', headSha: 'e'.repeat(40), headRef: 'x', closedAt: '', mergedAt: '2026-10-19T12:00:00Z', author: 'petedillo', petKeys: [], codex: [cx('changes-requested', 'e'.repeat(40), '2026-10-19T11:58:00Z')] };
    expect(mergedOverCodex(base)).toContain('merged anyway');
    expect(mergedOverCodex({ ...base, codex: [cx('changes-requested', 'f'.repeat(40), '2026-10-19T12:01:00Z')] })).toContain('after the merge');
    expect(mergedOverCodex({ ...base, codex: [cx('no-blocking', 'e'.repeat(40), '2026-10-19T11:58:00Z')] })).toBeNull();
    expect(mergedOverCodex({ ...base, codex: null })).toBeNull();
  });
});

describe('chunk', () => {
  it('splits at line breaks under the limit', () => {
    const text = Array.from({ length: 100 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n');
    const parts = chunk(text, 500);
    expect(parts.every((p) => p.length <= 500)).toBe(true);
    expect(parts.join('\n')).toBe(text);
  });
});

describe('ReportRunner', () => {
  const settings = (statePath: string): ReportSettings => ({
    org: 'o', repos: ['r'], appId: '1', installationId: '2', privateKeyPem: PEM, plane: null,
    enabled: new Set(['morning', 'audit', 'sweep']), staleDays: 3, statePath, vaultPath: '', cveSnapshotPath: '', cveFileItems: false,
  });
  const log = { info() {}, warn() {}, error() {} };
  const dir = () => join(mkdtempSync(join(tmpdir(), 'rep-')), 'state.json');

  it('sends a due report once and remembers the date across a restart', async () => {
    const sent: string[] = [];
    const path = dir();
    const mk = () => new ReportRunner({ settings: settings(path), github: fakeGh(), plane: null, sender: { send: async (t) => void sent.push(t) }, log, now: () => AT });
    await mk().tick();
    expect(sent.length).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(path, 'utf8')).dates.morning).toBe('2026-10-26');
    const before = sent.length;
    await mk().tick();
    expect(sent.length).toBe(before);
  });
  it('sends no scheduled report on a school day', async () => {
    const sent: string[] = [];
    const r = new ReportRunner({ settings: settings(dir()), github: fakeGh(), plane: null, sender: { send: async (t) => void sent.push(t) }, log, now: () => new Date('2026-10-21T22:50:00Z') });
    await r.tick();
    expect(sent).toEqual([]);
  });
  it('sends a failure DM when neither GitHub nor Plane can be read, and still counts the day', async () => {
    const sent: string[] = [];
    const gh = fakeGh();
    gh.get = async () => { throw new Error('HTTP 401'); };
    const r = new ReportRunner({ settings: settings(dir()), github: gh, plane: null, sender: { send: async (t) => void sent.push(t) }, log, now: () => AT });
    await r.tick();
    expect(sent[0]).toContain('report failed');
    expect(r.status().last.morning).toMatchObject({ ok: false });
  });
  it('does not count a report whose DM failed, so the next tick tries again', async () => {
    let fail = true;
    const sent: string[] = [];
    const path = dir();
    const r = new ReportRunner({ settings: settings(path), github: fakeGh(), plane: null, sender: { send: async (t) => { if (fail) throw new Error('discord down'); sent.push(t); } }, log, now: () => AT });
    await r.tick();
    expect(sent.length).toBe(0);
    fail = false;
    await r.tick();
    expect(sent.length).toBeGreaterThan(0);
  });
  it('sends no DM and keeps nothing when the morning queue is quiet and the DMs are off', async () => {
    const sent: string[] = [];
    const kept: { name: string; text: string }[] = [];
    // A Plane that reads cleanly, so no report is INCOMPLETE and none has a reason to DM.
    const plane = {
      read: async () => ({ ok: true as const, items: [], states: 0, labels: 0 }),
      lastComment: async () => null,
      cycles: async () => ({ ok: true as const, current: null, previous: null, next: null, upcoming: [], dated: 0, undated: 0 }),
      createItem: async () => ({ status: 'exists' as const }),
    };
    const r = new ReportRunner({ settings: settings(dir()), github: fakeGh(), plane, sender: { send: async (t) => void sent.push(t) }, log, now: () => AT, dm: false, keep: (rec) => (kept.push(rec), true) });
    await r.tick();
    expect(sent.filter((t) => !t.includes('INCOMPLETE'))).toEqual([]);
    // Nothing needs Pedro, so the morning queue is quiet: not sent, not kept, and the day is spent.
    expect(kept.some((k) => k.name === 'morning')).toBe(false);
    expect(r.status().last.morning?.detail).toContain('quiet');
    expect(r.status().last.morning?.where).toBe('none');
    expect(sent.some((t) => t.includes('Morning queue') || t.includes('Needs you'))).toBe(false);
  });
  it('sends the DM when a report cannot be kept, so quiet never loses one', async () => {
    const sent: string[] = [];
    const notKept = new ReportRunner({ settings: settings(dir()), github: fakeGh(), plane: null, sender: { send: async (t) => void sent.push(t) }, log, now: () => AT, dm: false, keep: () => false });
    await notKept.tick();
    expect(sent.length).toBeGreaterThan(0);
    const throwing: string[] = [];
    const r2 = new ReportRunner({ settings: settings(dir()), github: fakeGh(), plane: null, sender: { send: async (t) => void throwing.push(t) }, log, now: () => AT, dm: false, keep: () => { throw new Error('disk full'); } });
    await r2.tick();
    expect(throwing.length).toBeGreaterThan(0);
  });
  it('sends an INCOMPLETE report as a DM even when it is kept', async () => {
    const sent: string[] = [];
    const kept: string[] = [];
    const gh = fakeGh();
    // A read that fails leaves the report marked INCOMPLETE; GitHub failing for one repo is enough.
    const base = gh.get.bind(gh);
    gh.get = async (...a: Parameters<typeof base>) => { if (String(a[0]).includes('pulls')) throw new Error('HTTP 502'); return base(...a); };
    const r = new ReportRunner({ settings: settings(dir()), github: gh, plane: null, sender: { send: async (t) => void sent.push(t) }, log, now: () => AT, dm: false, keep: (rec) => (kept.push(rec.name), true) });
    await r.tick();
    expect(r.status().last.morning?.incomplete).toBe(true);
    expect(kept.length).toBeGreaterThan(0);
    expect(sent.some((t) => t.includes('INCOMPLETE'))).toBe(true);
    // The DM is a short pointer, not the whole report.
    expect(sent.every((t) => t.length < 600)).toBe(true);
    expect(sent.join('\n')).toContain('The full list is on the dashboard.');
  });
  it('keeps an INCOMPLETE sweep on the dashboard and sends no DM', async () => {
    const sent: string[] = [];
    const kept: string[] = [];
    const gh = fakeGh();
    const base = gh.get.bind(gh);
    gh.get = async (...a: Parameters<typeof base>) => { if (String(a[0]).includes('pulls')) throw new Error('HTTP 502'); return base(...a); };
    const r = new ReportRunner({ settings: settings(dir()), github: gh, plane: null, sender: { send: async (t) => void sent.push(t) }, log, now: () => AT, dm: false, keep: (rec) => (kept.push(rec.name), true) });
    await r.run('sweep', { markRun: false });
    expect(kept).toEqual(['sweep']);
    expect(sent).toEqual([]);
    expect(r.status().last.sweep?.incomplete).toBe(true);
    expect(r.status().last.sweep?.detail).toContain('no DM');
  });
  it('keeps an INCOMPLETE hanging audit on the dashboard and sends no DM', async () => {
    const sent: string[] = [];
    const kept: string[] = [];
    const gh = fakeGh();
    gh.get = async () => { throw new Error('HTTP 404'); };
    // Plane reads fine, so the only gap is the repository GitHub could not list.
    const plane = { read: async () => planeOk([]), cycles: async () => undefined, lastComment: async () => '' } as unknown as ConstructorParameters<typeof ReportRunner>[0]['plane'];
    const r = new ReportRunner({ settings: settings(dir()), github: gh, plane, sender: { send: async (t) => void sent.push(t) }, log, now: () => AT, dm: false, keep: (rec) => (kept.push(rec.name), true) });
    await r.run('audit', { markRun: false });
    expect(kept).toEqual(['audit']);
    expect(sent).toEqual([]);
    expect(r.status().last.audit?.incomplete).toBe(true);
    expect(r.status().last.audit?.detail).toContain('no DM');
    expect(r.status().last.audit?.detail).not.toContain('Plane');
  });
  it('still sends a failed report as a DM when the DMs are off', async () => {
    const sent: string[] = [];
    const gh = fakeGh();
    gh.get = async () => { throw new Error('HTTP 401'); };
    const r = new ReportRunner({ settings: settings(dir()), github: gh, plane: null, sender: { send: async (t) => void sent.push(t) }, log, now: () => AT, dm: false, keep: () => true });
    await r.tick();
    expect(sent[0]).toContain('report failed');
  });
  it('reads Plane as not read when no key is set, and says so in the report', async () => {
    const sent: string[] = [];
    const r = new ReportRunner({ settings: settings(dir()), github: fakeGh({ open: [rawPr(1)] }), plane: null, sender: { send: async (t) => void sent.push(t) }, log, now: () => AT });
    await r.run('morning', { markRun: false });
    expect(sent.join('\n')).toContain('Plane not read');
    expect(sent.join('\n')).toContain('INCOMPLETE');
  });
});

describe('incompleteReason', () => {
  it('names the first gaps of a CVE report', async () => {
    const { incompleteReason } = await import('./runner.js');
    const text = ['⚠ INCOMPLETE **CVE check**', '', '**Not checked**', '- pi1 was not scanned: no key', '- OSV paged', '- third'].join('\n');
    expect(incompleteReason(text)).toBe('pi1 was not scanned: no key; OSV paged (+1 more)');
  });
  it('reads the snapshot gap block', async () => {
    const { incompleteReason } = await import('./runner.js');
    const text = ['x', '**⚠ Not read, so these results are incomplete:**', '- Plane was not read'].join('\n');
    expect(incompleteReason(text)).toBe('Plane was not read');
  });
  it('says so when a report is incomplete with no gap line', async () => {
    const { incompleteReason } = await import('./runner.js');
    expect(incompleteReason('⚠ INCOMPLETE only')).toBe('no gap line found in the report');
  });
});

describe('incompleteReason, redaction and caps', () => {
  it('replaces URLs and clips each gap', async () => {
    const { incompleteReason } = await import('./runner.js');
    const text = ['**Not checked**', `- plane not read: 401 https://plane.example/api/x?token=SECRET ${'y'.repeat(200)}`].join('\n');
    const out = incompleteReason(text);
    expect(out).not.toContain('SECRET');
    expect(out).toContain('<url>');
    expect(out.length).toBeLessThanOrEqual(80);
  });
  it('does not count the cap marker as a gap', async () => {
    const { incompleteReason } = await import('./runner.js');
    const text = ['**Not checked**', '- a', '- b', '- c', '- … 2 more'].join('\n');
    expect(incompleteReason(text)).toBe('a; b (+1 more)');
  });
});

describe('driftRecordId', () => {
  it('two runs in the same minute get different ids that fit the hub id format', async () => {
    const { driftRecordId } = await import('./index.js');
    const at = new Date('2026-11-17T11:15:30Z');
    const a = driftRecordId(at, () => 0.1);
    const b = driftRecordId(at, () => 0.7);
    expect(a).not.toBe(b);
    for (const id of [a, b]) expect(id).toMatch(/^\d{4}-\d{2}-\d{2}-[a-z0-9]{1,16}$/);
    expect(a.startsWith('2026-11-17-1115')).toBe(true);
  });
});

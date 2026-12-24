import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { endedTags, endedText, JobTracker, parseStamp, STALE_MS, stateOf } from './tracker.js';

const T0 = Date.parse('2026-12-24T20:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

interface FakeRun {
  id: number;
  path: string;
  display_title: string;
  status: string;
  conclusion: string | null;
  event: string;
  created_at: string;
  updated_at: string;
  html_url: string;
}

const run = (id: number, over: Partial<FakeRun> = {}): FakeRun => ({
  id,
  path: '.github/workflows/lab-action.yml',
  display_title: `lab-action playbook_check access/configure-lab-read.yml [CHG-0030 PET-1258]`,
  status: 'in_progress',
  conclusion: null,
  event: 'workflow_dispatch',
  created_at: iso(T0 - 60_000),
  updated_at: iso(T0 - 30_000),
  html_url: `https://github.com/PeteDio-Labs/petedio-iac/actions/runs/${id}`,
  ...over,
});

function world(opts: { primed?: boolean; queueState?: unknown; seen?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-'));
  const statePath = join(dir, 'job-tracker.json');
  const queueStatePath = join(dir, 'apply-queue.json');
  if (opts.primed !== false) writeFileSync(statePath, opts.seen ?? JSON.stringify({ seen: [] }));
  if (opts.queueState) writeFileSync(queueStatePath, JSON.stringify(opts.queueState));
  const w = {
    now: T0,
    runs: [] as FakeRun[],
    jobs: new Map<number, unknown[]>(),
    fail: '' as string,
    journalOk: true,
    entries: [] as Array<{ text: string; tags: string[] }>,
    paths: [] as string[],
    statePath,
  };
  const fetchImpl = (async (url: string | URL) => {
    const u = new URL(String(url));
    w.paths.push(u.pathname + u.search);
    if (w.fail && u.search.includes(w.fail)) return new Response('no', { status: 502 });
    const m = /\/actions\/runs\/(\d+)\/jobs/.exec(u.pathname);
    if (m) return Response.json({ jobs: w.jobs.get(Number(m[1])) ?? [] });
    const q = u.searchParams;
    const list = w.runs.filter((r) => {
      if (q.get('status')) return r.status === q.get('status');
      if (q.get('event') !== r.event) return false;
      return q.get('branch') ? r.event === 'push' : true;
    });
    return Response.json({ workflow_runs: list });
  }) as unknown as typeof fetch;
  const tracker = new JobTracker({
    repo: 'PeteDio-Labs/petedio-iac',
    token: async () => 'fake-token',
    journal: async (text, tags) => {
      if (!w.journalOk) return false;
      w.entries.push({ text, tags });
      return true;
    },
    statePath,
    queueStatePath,
    log: { info: () => {}, error: () => {} },
    fetchImpl,
    now: () => w.now,
  });
  return { w, tracker };
}

describe('parseStamp', () => {
  test('reads change, PET and request id from the end of a title', () => {
    expect(parseStamp('lab-action playbook_apply x.yml [CHG-0028 PET-1248 q04641e97a6f9]')).toEqual({ change: 'CHG-0028', pet: 'PET-1248', request: 'q04641e97a6f9' });
    expect(parseStamp('lab-action guest_restart 222 [solo PET-1069 r1a2b]')).toEqual({ change: 'solo', pet: 'PET-1069', request: 'r1a2b' });
    expect(parseStamp('terraform apply')).toEqual({ change: null, pet: null, request: null });
  });
});

describe('stateOf', () => {
  test('maps GitHub status and conclusion, and flags a run unfinished past STALE_MS', () => {
    const at = (s: string, c: string | null, age = 0) => stateOf({ status: s, conclusion: c, updated_at: iso(T0 - age) }, T0);
    expect(at('completed', 'success')).toBe('succeeded');
    expect(at('completed', 'failure')).toBe('failed');
    expect(at('completed', 'timed_out')).toBe('failed');
    expect(at('completed', 'cancelled')).toBe('cancelled');
    expect(at('completed', 'skipped')).toBe('ended');
    expect(at('waiting', null, 10 * STALE_MS)).toBe('waiting');
    expect(at('in_progress', null)).toBe('running');
    expect(at('in_progress', null, STALE_MS + 1)).toBe('stale');
    expect(at('queued', null, STALE_MS + 1)).toBe('stale');
    expect(at('something_new', null)).toBe('stale');
  });
});

describe('JobTracker', () => {
  test('lists lab runs only, with their state, and counts what it read', async () => {
    const { w, tracker } = world();
    w.runs = [run(1), run(2, { path: '.github/workflows/validate.yml' }), run(3, { status: 'waiting' })];
    await tracker.tick();
    const s = tracker.snapshot();
    expect(s.lastError).toBeNull();
    expect(s.readAt).toBe(iso(T0));
    expect(s.jobs.map((j) => [j.id, j.state])).toEqual([[3, 'waiting'], [1, 'running']]);
    expect(s.counts.running).toBe(1);
    expect(s.counts.waiting).toBe(1);
    expect(s.examined.queries).toBe(4);
    expect(s.examined.runs).toBeGreaterThanOrEqual(3);
    expect(s.jobs[1]!.pet).toBe('PET-1258');
    expect(s.jobs[1]!.change).toBe('CHG-0030');
  });

  test('a failed read is an error with a time, never an empty list that looks fine', async () => {
    const { w, tracker } = world();
    w.fail = 'status=waiting';
    await tracker.tick();
    const s = tracker.snapshot();
    expect(s.lastError).toContain('HTTP 502');
    expect(s.readAt).not.toBeNull();
  });

  test('a run that ends writes one journal entry tagged for its PET, and never twice', async () => {
    const { w, tracker } = world();
    w.runs = [run(10)];
    await tracker.tick();
    expect(w.entries).toHaveLength(0);
    w.runs = [run(10, { status: 'completed', conclusion: 'success', updated_at: iso(T0 + 4 * 60_000) })];
    w.now = T0 + 5 * 60_000;
    await tracker.tick();
    await tracker.tick();
    expect(w.entries).toHaveLength(1);
    expect(w.entries[0]!.tags).toEqual(['job-ended', 'job-succeeded', 'pet-1258', 'chg-0030']);
    expect(w.entries[0]!.text).toContain('Lab job succeeded');
    expect(w.entries[0]!.text).toContain('5 min');
    // A restart reads the file and does not write it again.
    const { w: w2, tracker: again } = world({ seen: readFileSync(w.statePath, 'utf8') });
    w2.runs = w.runs;
    await again.tick();
    expect(w2.entries).toHaveLength(0);
  });

  test('a failed run names its failed job and step before its entry is written', async () => {
    const { w, tracker } = world();
    w.runs = [run(20, { status: 'completed', conclusion: 'failure' })];
    w.jobs.set(20, [
      { name: 'check', conclusion: 'success', steps: [] },
      { name: 'run', conclusion: 'failure', steps: [{ name: 'Sign in to Vault', conclusion: 'success' }, { name: 'Run the action', conclusion: 'failure' }] },
    ]);
    await tracker.tick();
    const j = tracker.snapshot().jobs[0]!;
    expect(j.failed).toEqual({ job: 'run', step: 'Run the action' });
    expect(w.entries[0]!.text).toContain('Failed: run, step "Run the action"');
    expect(w.entries[0]!.tags).toContain('job-failed');
    // The jobs are read once, not on every pass.
    const reads = w.paths.filter((p) => p.includes('/jobs')).length;
    await tracker.tick();
    expect(w.paths.filter((p) => p.includes('/jobs')).length).toBe(reads);
  });

  test('a cancelled run and a run on a dead runner still show, from GitHub, with no push from the runner', async () => {
    const { w, tracker } = world();
    w.runs = [run(30, { status: 'completed', conclusion: 'cancelled' }), run(31, { updated_at: iso(T0 - STALE_MS - 60_000) })];
    await tracker.tick();
    const s = tracker.snapshot();
    expect(s.jobs.find((j) => j.id === 30)!.state).toBe('cancelled');
    expect(s.jobs.find((j) => j.id === 31)!.state).toBe('stale');
    expect(w.entries.map((e) => e.tags[1])).toEqual(['job-cancelled']);
  });

  test('a journal that refuses is tried again on the next pass', async () => {
    const { w, tracker } = world();
    w.runs = [run(40, { status: 'completed', conclusion: 'success' })];
    w.journalOk = false;
    await tracker.tick();
    expect(w.entries).toHaveLength(0);
    w.journalOk = true;
    await tracker.tick();
    expect(w.entries).toHaveLength(1);
  });

  test('the first start records the runs that already ended, and writes none of them', async () => {
    const { w, tracker } = world({ primed: false });
    w.runs = [run(50, { status: 'completed', conclusion: 'success' })];
    await tracker.tick();
    expect(w.entries).toHaveLength(0);
    expect(existsSync(w.statePath)).toBe(true);
    w.runs.push(run(51, { status: 'completed', conclusion: 'success' }));
    await tracker.tick();
    expect(w.entries.map((e) => e.text.includes('/51'))).toEqual([true]);
  });

  test('names the apply queue a run belongs to, from the queue state, read only', async () => {
    const { w, tracker } = world({ queueState: { 'lab-read-1': { 'x.yml': { state: 'started', requestId: 'q04641e97a6f9', at: 1 } } } });
    w.runs = [run(60, { status: 'waiting', display_title: 'lab-action playbook_apply x.yml [CHG-0030 PET-1258 q04641e97a6f9]' })];
    await tracker.tick();
    expect(tracker.snapshot().jobs[0]!.queue).toBe('lab-read-1');
  });
});

describe('the journal entry', () => {
  test('carries no more than GitHub shows publicly', () => {
    const job = {
      id: 1, workflow: 'lab-action.yml', title: 'lab-action lab_verify all [solo PET-9]', state: 'failed' as const, status: 'completed', conclusion: 'failure',
      event: 'workflow_dispatch', change: 'solo', pet: 'PET-9', queue: null, created: '', updated: '', minutes: 2, failed: { job: 'run', step: null }, url: 'https://x/1',
    };
    expect(endedTags(job)).toEqual(['job-ended', 'job-failed', 'pet-9']);
    expect(endedText(job)).toBe('Lab job failed: lab-action lab_verify all [solo PET-9] (lab-action.yml, 2 min). Failed: run. For PET-9. https://x/1');
  });
});

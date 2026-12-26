import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeploy, type Alert } from './alert.js';
import { ALERT_MAX_AGE_MS, endedTags, endedText, JobTracker, minimalText, parseStamp, STALE_MS, STALE_RUNNING_MS, stateOf } from './tracker.js';

const T0 = Date.parse('2026-12-24T20:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

interface FakeRun {
  id: number;
  run_attempt?: number;
  path: string;
  display_title: string;
  head_commit?: { message: string };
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

function world(opts: { primed?: boolean; queueState?: unknown; seen?: string; noJournal?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-'));
  const statePath = join(dir, 'job-tracker.json');
  const queueStatePath = join(dir, 'apply-queue.json');
  if (opts.primed !== false) writeFileSync(statePath, opts.seen ?? JSON.stringify({ seen: [] }));
  if (opts.queueState) writeFileSync(queueStatePath, JSON.stringify(opts.queueState));
  const w = {
    now: T0,
    runs: [] as FakeRun[],
    jobs: new Map<number, unknown[]>(),
    /** Runs the lists no longer return, but a read by id still finds. */
    hidden: [] as FakeRun[],
    jobsStatus: 200,
    missing: '' as string,
    pageSize: 1_000,
    journalDelay: 0,
    fail: '' as string,
    journalOk: true as boolean | 'refused',
    /** The journal refuses any text matching this, as its secret scan does. */
    refuse: null as RegExp | null,
    entries: [] as Array<{ text: string; tags: string[] }>,
    paths: [] as string[],
    statePath,
  };
  const fetchImpl = (async (url: string | URL) => {
    const u = new URL(String(url));
    w.paths.push(u.pathname + u.search);
    if (w.fail && (u.pathname + u.search).includes(w.fail)) return new Response('no', { status: 502 });
    const jobsOf = /\/actions\/runs\/(\d+)\/attempts\/\d+\/jobs$/.exec(u.pathname);
    if (jobsOf) return w.jobsStatus === 200 ? Response.json({ jobs: w.jobs.get(Number(jobsOf[1])) ?? [] }) : new Response('gone', { status: w.jobsStatus });
    const one = /\/actions\/runs\/(\d+)$/.exec(u.pathname);
    if (one) {
      const r = [...w.runs, ...w.hidden].find((x) => x.id === Number(one[1]));
      return r ? Response.json(r) : new Response('gone', { status: 404 });
    }
    const wf = /\/actions\/workflows\/([^/]+)\/runs$/.exec(u.pathname);
    if (wf && wf[1] === w.missing) return new Response('no', { status: 404 });
    const since = u.searchParams.get('created')?.slice(2);
    const list = w.runs.filter((r) => (wf ? r.path.endsWith(`/${wf[1]}`) && (!since || r.created_at.slice(0, 19) >= since) : r.status === u.searchParams.get('status')));
    const page = Number(u.searchParams.get('page') ?? 1);
    return Response.json({ total_count: list.length, workflow_runs: list.slice((page - 1) * w.pageSize, page * w.pageSize) });
  }) as unknown as typeof fetch;
  const tracker = new JobTracker({
    repo: 'PeteDio-Labs/petedio-iac',
    token: async () => 'fake-token',
    journal: opts.noJournal ? null : async (text, tags) => {
      if (w.journalDelay) await Bun.sleep(w.journalDelay);
      if (w.journalOk !== true) return w.journalOk;
      if (w.refuse?.test(text)) return 'refused';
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

  test('reads the PET item from a push title, which has no stamp', () => {
    const pet = (t: string) => parseStamp(t).pet;
    expect(pet('PET-1085: list the card as the last lane (#1174)')).toBe('PET-1085');
    expect(pet("Add the card's GPU metrics (PET-1076) (#1172)")).toBe('PET-1076');
    expect(pet('Cap the deploy tokens (PET-724)')).toBe('PET-724');
    expect(pet('Add the AppRole and its seed script (PET-770, PET-771) (#900)')).toBe('PET-770');
    // A cut title and a key in the middle of a sentence name nothing.
    expect(pet('Add a CPU Whisper server behind the allowlist (PET-1…')).toBeNull();
    expect(pet('Undo what (PET-12) broke (#13)')).toBeNull();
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
    expect(at('in_progress', null, STALE_MS + 1)).toBe('running');
    expect(at('in_progress', null, STALE_RUNNING_MS + 1)).toBe('stale');
    expect(at('queued', null, STALE_MS + 1)).toBe('stale');
    expect(at('something_new', null)).toBe('stale');
  });
});

describe('JobTracker', () => {
  test('lists lab runs only, with their state, and counts what it read', async () => {
    const { w, tracker } = world();
    w.runs = [run(1), run(2, { path: '.github/workflows/validate.yml' }), run(3, { status: 'waiting' }), run(4, { path: '.github/workflows/terraform.yml', event: 'pull_request' })];
    await tracker.tick();
    const s = tracker.snapshot();
    expect(s.lastError).toBeNull();
    expect(s.readAt).toBe(iso(T0));
    expect(s.jobs.map((j) => [j.id, j.state])).toEqual([[3, 'waiting'], [1, 'running']]);
    expect(s.counts.running).toBe(1);
    expect(s.counts.waiting).toBe(1);
    expect(s.examined.queries).toBe(20);
    expect(s.examined.runs).toBeGreaterThanOrEqual(3);
    expect(s.jobs[1]!.pet).toBe('PET-1258');
    expect(s.jobs[1]!.change).toBe('CHG-0030');
  });

  test('a failed read is an error, and readAt marks only a pass that read every list', async () => {
    const { w, tracker } = world();
    w.fail = 'status=waiting';
    await tracker.tick();
    expect(tracker.snapshot().lastError).toContain('HTTP 502');
    expect(tracker.snapshot().readAt).toBeNull();
    w.fail = '';
    await tracker.tick();
    expect(tracker.snapshot().readAt).toBe(iso(T0));
    w.now = T0 + 60_000;
    w.fail = 'status=waiting';
    await tracker.tick();
    expect(tracker.snapshot().readAt).toBe(iso(T0));
  });

  test('a run that drops off every list is read by its id, so its end still shows', async () => {
    const { w, tracker } = world();
    w.runs = [run(70, { status: 'waiting' })];
    await tracker.tick();
    w.hidden = [run(70, { status: 'completed', conclusion: 'cancelled' })];
    w.runs = [];
    await tracker.tick();
    expect(tracker.snapshot().jobs[0]!.state).toBe('cancelled');
    expect(tracker.snapshot().examined.refreshed).toBe(1);
    expect(w.entries.map((e) => e.tags[1])).toEqual(['job-cancelled']);
  });

  test('a run approved more than a day after it started is still written when it ends', async () => {
    const { w, tracker } = world();
    const old = iso(T0 - 30 * 3_600_000);
    w.runs = [run(120, { status: 'waiting', created_at: old, updated_at: old })];
    await tracker.tick();
    w.hidden = [run(120, { status: 'completed', conclusion: 'success', created_at: old, updated_at: iso(T0) })];
    w.runs = [];
    await tracker.tick();
    expect(w.entries.map((e) => e.tags[1])).toEqual(['job-succeeded']);
    expect(tracker.snapshot().jobs).toHaveLength(1);
  });

  test('a re-run of a run older than a day is listed while it runs', async () => {
    const { w, tracker } = world();
    const old = iso(T0 - 30 * 3_600_000);
    w.runs = [run(130, { status: 'in_progress', run_attempt: 2, created_at: old })];
    await tracker.tick();
    expect(tracker.snapshot().jobs[0]!.state).toBe('running');
  });

  test('reads every page of a busy workflow', async () => {
    const { w, tracker } = world();
    w.pageSize = 100;
    w.runs = Array.from({ length: 150 }, (_, i) => run(1_000 + i, { status: 'completed', conclusion: 'success' }));
    await tracker.tick();
    expect(tracker.snapshot().jobs).toHaveLength(150);
  });

  test('a lab workflow file that is gone is named, and the other lists are still read', async () => {
    const { w, tracker } = world();
    w.missing = 'keys.yml';
    w.runs = [run(140)];
    await tracker.tick();
    const s = tracker.snapshot();
    expect(s.lastError).toBeNull();
    expect(s.warnings).toEqual(['no workflow keys.yml in the repository']);
    expect(s.jobs).toHaveLength(1);
  });

  test('a passing error on a jobs read is tried again before the entry is written', async () => {
    const { w, tracker } = world();
    w.jobsStatus = 502;
    w.runs = [run(150, { status: 'completed', conclusion: 'failure' })];
    w.jobs.set(150, [{ name: 'run', conclusion: 'failure', steps: [{ name: 'Apply', conclusion: 'failure' }] }]);
    await tracker.tick();
    expect(w.entries).toHaveLength(0);
    w.jobsStatus = 200;
    await tracker.tick();
    expect(w.entries[0]!.text).toContain('step "Apply"');
  });

  test('a jobs read that keeps failing writes the entry without its step on the third pass', async () => {
    const { w, tracker } = world();
    w.jobsStatus = 502;
    w.runs = [run(160, { status: 'completed', conclusion: 'failure' })];
    await tracker.tick();
    await tracker.tick();
    expect(w.entries).toHaveLength(0);
    await tracker.tick();
    expect(w.entries[0]!.text).toContain('Failed: jobs unreadable (HTTP 502).');
  });

  test('a gone run writes its entry on the first jobs read', async () => {
    const { w, tracker } = world();
    w.jobsStatus = 410;
    w.runs = [run(170, { status: 'completed', conclusion: 'failure' })];
    await tracker.tick();
    expect(w.entries[0]!.text).toContain('jobs unreadable (HTTP 410)');
  });

  test('a run read by id that fails leaves the pass whole', async () => {
    const { w, tracker } = world();
    w.runs = [run(180, { status: 'waiting' }), run(181, { status: 'completed', conclusion: 'success' })];
    await tracker.tick();
    w.runs = [run(181, { status: 'completed', conclusion: 'success' })];
    w.fail = '/actions/runs/180';
    await tracker.tick();
    expect(tracker.snapshot().lastError).toBeNull();
    expect(tracker.snapshot().examined.refreshed).toBe(1);
    expect(w.entries).toHaveLength(1);
  });

  test('a tap held for days and an old re-run are kept while a list returns them', async () => {
    const { w, tracker } = world();
    const old = iso(T0 - 5 * 24 * 3_600_000);
    w.runs = [run(190, { status: 'waiting', created_at: old, updated_at: old }), run(191, { status: 'in_progress', run_attempt: 2, created_at: old, updated_at: old })];
    await tracker.tick();
    expect(tracker.snapshot().jobs.map((j) => j.id)).toEqual([191, 190]);
  });

  test('an ended run is forgotten a day after its end, and only once its entry is written', async () => {
    const { w, tracker } = world();
    w.runs = [run(200, { status: 'completed', conclusion: 'success' })];
    w.journalOk = false;
    await tracker.tick();
    w.runs = [];
    w.now = T0 + 25 * 3_600_000;
    await tracker.tick();
    expect(tracker.snapshot().jobs).toHaveLength(1);
    w.journalOk = true;
    await tracker.tick();
    expect(w.entries).toHaveLength(1);
    await tracker.tick();
    expect(tracker.snapshot().jobs).toHaveLength(0);
  });

  test('a refused entry is written again in its minimal form, once', async () => {
    const { w, tracker } = world();
    w.refuse = /token/;
    w.runs = [run(210, { status: 'completed', conclusion: 'failure' })];
    w.jobs.set(210, [{ name: 'run', conclusion: 'failure', steps: [{ name: 'Mint token: ok-done', conclusion: 'failure' }] }]);
    await tracker.tick();
    await tracker.tick();
    expect(w.entries).toHaveLength(1);
    expect(w.entries[0]!.text).toStartWith('Lab job failed: petedio-iac run 210, attempt 1. For PET-1258 on CHG-0030.');
    expect(w.entries[0]!.tags).toContain('pet-1258');
  });

  test('two passes at once write one entry', async () => {
    const { w, tracker } = world();
    w.runs = [run(80, { status: 'completed', conclusion: 'success' })];
    w.journalDelay = 20;
    await Promise.all([tracker.tick(), tracker.tick()]);
    expect(w.entries).toHaveLength(1);
  });

  test('a re-run is a new end, and does not show the first attempt failure', async () => {
    const { w, tracker } = world();
    w.runs = [run(90, { status: 'completed', conclusion: 'failure' })];
    w.jobs.set(90, [{ name: 'run', conclusion: 'failure', steps: [{ name: 'Apply', conclusion: 'failure' }] }]);
    await tracker.tick();
    w.runs = [run(90, { status: 'completed', conclusion: 'success', run_attempt: 2 })];
    await tracker.tick();
    const j = tracker.snapshot().jobs[0]!;
    expect(j.attempt).toBe(2);
    expect(j.failed).toBeNull();
    expect(w.entries.map((e) => e.tags[1])).toEqual(['job-failed', 'job-succeeded']);
    expect(w.entries[1]!.text).toContain('attempt 2');
  });

  test('jobs that cannot be read hold no other entry', async () => {
    const { w, tracker } = world();
    w.jobsStatus = 404;
    w.runs = [run(100, { status: 'completed', conclusion: 'failure' }), run(101, { status: 'completed', conclusion: 'success' })];
    await tracker.tick();
    expect(tracker.snapshot().lastError).toBeNull();
    expect(w.entries).toHaveLength(2);
    expect(tracker.snapshot().jobs.find((j) => j.id === 100)!.failed!.job).toContain('HTTP 404');
  });

  test('with no journal the snapshot says so', async () => {
    const { w, tracker } = world({ noJournal: true });
    w.runs = [run(110, { status: 'completed', conclusion: 'success' })];
    await tracker.tick();
    expect(tracker.snapshot().journal).toBe('off');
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
    w.runs = [run(30, { status: 'completed', conclusion: 'cancelled' }), run(31, { status: 'queued', updated_at: iso(T0 - STALE_MS - 60_000) })];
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
    expect(w.entries.map((e) => e.text.includes('run 51.'))).toEqual([true]);
  });

  test('names the apply queue a run belongs to, from the queue state, read only', async () => {
    const { w, tracker } = world({ queueState: { 'lab-read-1': { 'x.yml': { state: 'started', requestId: 'q04641e97a6f9', at: 1 } } } });
    w.runs = [run(60, { status: 'waiting', display_title: 'lab-action playbook_apply x.yml [CHG-0030 PET-1258 q04641e97a6f9]' })];
    await tracker.tick();
    expect(tracker.snapshot().jobs[0]!.queue).toBe('lab-read-1');
  });
});

describe('a push run with a cut title', () => {
  test("takes the PET item from the commit's first line", async () => {
    const { w, tracker } = world();
    w.runs = [run(70, { event: 'push', display_title: 'Add a CPU Whisper server (PET-1…', head_commit: { message: 'Add a CPU Whisper server (PET-1111) (#12)\n\nAfter (PET-2).' } })];
    await tracker.tick();
    expect(tracker.snapshot().jobs[0]!.pet).toBe('PET-1111');
  });
});

describe('the journal entry', () => {
  test('carries no more than GitHub shows publicly', () => {
    const job = {
      id: 1, attempt: 1, workflow: 'lab-action.yml', title: 'lab-action lab_verify all [solo PET-9]', state: 'failed' as const, status: 'completed', conclusion: 'failure',
      event: 'workflow_dispatch', change: 'solo', pet: 'PET-9', queue: null, created: '', updated: '', minutes: 2, failed: { job: 'run', step: null }, url: 'https://x/1',
    };
    expect(endedTags(job)).toEqual(['job-ended', 'job-failed', 'pet-9']);
    expect(endedText(job)).toBe('Lab job failed: lab-action lab_verify all [solo PET-9] (lab-action.yml, 2 min). Failed: run. For PET-9. petedio-iac run 1.');
  });

  test('passes the journal secret scan: no run of 48 URL-safe characters, even for a long playbook path', () => {
    // The journal refuses /(?:[A-Fa-f0-9]{40,}|[A-Za-z0-9+/_-]{48,}={0,2})/ (hippocampus src/scrub.ts); a run URL tripped it live.
    const scan = /(?:[A-Fa-f0-9]{40,}|[A-Za-z0-9+/_-]{48,}={0,2})/;
    const job = {
      id: 51665281769, attempt: 1, workflow: 'lab-action.yml', title: 'lab-action playbook_apply services/configure-very-long-service-name-gateway-252.yml [CHG-0002 PET-1076 qc3c5359c2135]',
      state: 'failed' as const, status: 'completed', conclusion: 'failure', event: 'workflow_dispatch', change: 'CHG-0002', pet: 'PET-1076', queue: 'gpu-1', created: '', updated: '', minutes: 6,
      failed: { job: 'run', step: 'Run the action' }, url: 'https://github.com/PeteDio-Labs/petedio-iac/actions/runs/51665281769',
    };
    const text = endedText(job);
    expect(scan.test(text)).toBe(false);
    // The 40-character pattern, against a pinned SHA in an unnamed step's name.
    const forty = /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{40}(?![A-Za-z0-9+/])/;
    const pinned = endedText({ ...job, failed: { job: 'run', step: 'Run actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10' } });
    expect(forty.test(pinned) || scan.test(pinned)).toBe(false);
    expect(pinned).toContain('checkout@df4cb1c069…');
    expect(minimalText(job)).toBe('Lab job failed: petedio-iac run 51665281769, attempt 1. For PET-1076 on CHG-0002. The journal refused the full entry; read it with list_lab_jobs.');
    expect(text).toContain('petedio-iac run 51665281769');
    expect(text).toContain('services/ configure-very-long-service-name-gateway-252.yml');
  });
});

describe('stopped deploy', () => {
  const failedRun = (over: Partial<FakeRun> = {}) =>
    run(7, { path: '.github/workflows/deploy-uptime-kuma.yml', display_title: 'deploy-uptime-kuma', status: 'completed', conclusion: 'failure', ...over });

  function alertWorld(over: Partial<FakeRun> = {}, send = true) {
    const { w, tracker } = world({ noJournal: true });
    const sent: Alert[] = [];
    const state = { send };
    (tracker as unknown as { d: { alert: (a: Alert) => Promise<boolean> } }).d.alert = async (a) => {
      if (state.send) sent.push(a);
      return state.send;
    };
    w.runs = [failedRun(over)];
    w.jobs.set(7, [{ name: 'deploy', conclusion: 'failure', steps: [{ name: 'Deploy uptime-kuma', conclusion: 'failure' }] }]);
    return { w, tracker, sent, state };
  }

  test('one message, with the failed step and the run link', async () => {
    const { tracker, sent } = alertWorld();
    await tracker.tick();
    await tracker.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message).toContain('A deploy stopped: deploy-uptime-kuma.');
    expect(sent[0]!.message).toContain('"Deploy uptime-kuma"');
    expect(sent[0]!.url).toContain('/actions/runs/7');
  });

  test('a message the hub did not send is tried again', async () => {
    const { tracker, sent, state } = alertWorld({}, false);
    await tracker.tick();
    state.send = true;
    await tracker.tick();
    expect(sent).toHaveLength(1);
  });

  test('a read, a success and an old failure stay quiet', async () => {
    for (const over of [
      { path: '.github/workflows/lab-action.yml', display_title: 'lab-action playbook_check x.yml [solo PET-1]' },
      { conclusion: 'success' },
      { updated_at: iso(T0 - ALERT_MAX_AGE_MS - 1) },
    ]) {
      const { tracker, sent } = alertWorld(over);
      await tracker.tick();
      expect(sent).toHaveLength(0);
    }
  });

  test('a playbook apply is a deploy, pull request CI and the patch window are not', () => {
    const j = (workflow: string, title: string, event = 'workflow_dispatch') => isDeploy({ workflow, title, event });
    expect(j('lab-action.yml', 'lab-action playbook_apply a.yml [solo PET-1]')).toBe(true);
    expect(j('terraform.yml', 'x', 'push')).toBe(true);
    expect(j('terraform.yml', 'x', 'merge_group')).toBe(false);
    expect(j('lab-window.yml', 'lab-window dispatch apps')).toBe(false);
    expect(j('keys.yml', 'keys list [r1]')).toBe(false);
    expect(j('rotate-secret.yml', 'rotate-secret plan lxc-ssh')).toBe(false);
    expect(j('rotate-secret.yml', 'rotate-secret rotate lxc-ssh')).toBe(true);
  });
});

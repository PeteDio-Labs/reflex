/**
 * The lab job tracker (PET-1260's sibling, Pedro 2026-12-24): every lab run's state in one place.
 *
 * Once a minute it reads petedio-iac's lab runs from GitHub with the lab-action App, the same token the apply
 * queue uses. It keeps each run's state, the change and PET key from the run title, the apply-queue id, and,
 * for a failed run, the first failed job and step. `/v1/jobs` serves the list, and Pulse's `list_lab_jobs`
 * reads it, so one call answers "what is running, what waits, what failed".
 *
 * When a run ends, it writes one entry to the Hippocampus journal, tagged `job-ended` and with the run's PET
 * key and change, so the thread that owns the item reads it without polling. It sends nothing to Discord:
 * a tap and a failure Pedro must act on keep their own paths.
 *
 * ⚠ GITHUB IS THE SOURCE, NOT THE RUNNER. A runner that dies or a run that is cancelled cannot report its
 * own end. GitHub can, so nothing here waits on a runner to push. A run GitHub still calls `in_progress` or
 * `queued` past STALE_MS is marked `stale`, which says "look", never "failed".
 *
 * ⚠ A FAILED READ IS AN ERROR, NEVER AN EMPTY LIST. The snapshot carries `lastError` and when it last read,
 * and the route refuses a tracker that has never read.
 *
 * ⚠ NO SECRET LEAVES. It keeps titles, states, times, job and step names and URLs, all of which GitHub shows
 * on the public repository's Actions page. It reads no log.
 */
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { GITHUB_API, githubHeaders } from '../vendors/github.js';

const TIMEOUT_MS = 15_000;
/** A run is kept this long after it was created. A run still waiting at a tap is kept until it ends. */
export const KEEP_MS = 24 * 3_600_000;
/** GitHub calls a run in_progress or queued this long after its last update: something is wrong. */
export const STALE_MS = 45 * 60_000;
/** Failed runs whose jobs are read per pass, so a burst of failures cannot spend the token's rate. */
const DETAIL_PER_PASS = 5;
/** Ended runs remembered, so a restart does not write their entries again. */
const SEEN_MAX = 2_000;

/** The petedio-iac workflows that act on the lab, AWS or Vault. Pull request CI is not a lab job. */
export const LAB_WORKFLOWS = new Set([
  'lab-action.yml',
  'lab-window.yml',
  'keys.yml',
  'rotate-secret.yml',
  'aws-apply.yml',
  'vault-config-apply.yml',
  'vault-config-protected-apply.yml',
  'deploy-offsite-watchdog.yml',
  'deploy-lab-watchdog.yml',
  'terraform.yml',
]);

/** The four reads each pass: dispatched and scheduled runs, applies on push to main, and every run at a tap. */
const QUERIES = ['event=workflow_dispatch', 'event=schedule', 'event=push&branch=main', 'status=waiting'];

export type JobState = 'queued' | 'waiting' | 'running' | 'stale' | 'succeeded' | 'failed' | 'cancelled' | 'ended';

export interface Job {
  id: number;
  workflow: string;
  title: string;
  state: JobState;
  /** GitHub's own status and conclusion, unchanged. */
  status: string;
  conclusion: string | null;
  event: string;
  change: string | null;
  pet: string | null;
  /** The apply queue's id when the apply queue dispatched the run. */
  queue: string | null;
  created: string;
  updated: string;
  /** Minutes from creation to the last update for an ended run, or to now for one that has not ended. */
  minutes: number;
  failed: { job: string; step: string | null } | null;
  url: string;
}

export interface JobsSnapshot {
  /** When the last pass finished, or null before the first. */
  readAt: string | null;
  /** The last pass's error, or null when it read every query. */
  lastError: string | null;
  /** What the last pass examined. */
  examined: { queries: number; runs: number; detailed: number };
  counts: Record<JobState, number>;
  jobs: Job[];
}

interface GhRun {
  id: number;
  name?: string;
  path?: string;
  display_title?: string;
  status: string;
  conclusion: string | null;
  event: string;
  created_at: string;
  updated_at: string;
  html_url: string;
}

interface GhJob {
  name: string;
  conclusion: string | null;
  steps?: Array<{ name: string; conclusion: string | null }>;
}

export interface TrackerDeps {
  repo: string;
  token: () => Promise<string>;
  /** Writes one journal entry. False means it was not written, so it is tried on the next pass. */
  journal: (text: string, tags: string[]) => Promise<boolean>;
  /** The tracker's own file: which ended runs it has written. */
  statePath: string;
  /** The apply queue's state file, read only, to name the queue a run belongs to. Empty when there is none. */
  queueStatePath: string;
  log: { info: (m: string) => void; error: (m: string) => void };
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** `[CHG-0030 PET-1258]`, `[solo PET-1069 r1a2b]` or `[CHG-0028 PET-1248 q04641e97a6f9]` at the end of a title. */
const STAMP = /\[(CHG-\d{4,}|solo) (PET-\d+)(?: ([a-z0-9-]{1,40}))?\]\s*$/;

export function parseStamp(title: string): { change: string | null; pet: string | null; request: string | null } {
  const m = STAMP.exec(title);
  return m ? { change: m[1] ?? null, pet: m[2] ?? null, request: m[3] ?? null } : { change: null, pet: null, request: null };
}

export function stateOf(r: Pick<GhRun, 'status' | 'conclusion' | 'updated_at'>, now: number): JobState {
  switch (r.status) {
    case 'completed':
      switch (r.conclusion) {
        case 'success':
          return 'succeeded';
        case 'failure':
        case 'timed_out':
        case 'startup_failure':
          return 'failed';
        case 'cancelled':
          return 'cancelled';
        default:
          // neutral, skipped, stale, action_required: ended, but neither passed nor failed.
          return 'ended';
      }
    case 'waiting':
      return 'waiting';
    case 'in_progress':
      return now - Date.parse(r.updated_at) > STALE_MS ? 'stale' : 'running';
    case 'queued':
    case 'pending':
    case 'requested':
      return now - Date.parse(r.updated_at) > STALE_MS ? 'stale' : 'queued';
    default:
      // A status GitHub adds later is shown as stale, so it is looked at rather than read as fine.
      return 'stale';
  }
}

const workflowOf = (r: GhRun): string => (r.path ?? '').split('/').pop() ?? '';
const ENDED: ReadonlySet<JobState> = new Set(['succeeded', 'failed', 'cancelled', 'ended']);

export class JobTracker {
  private runs = new Map<number, GhRun>();
  private failed = new Map<number, { job: string; step: string | null }>();
  private seen = new Set<number>();
  private primed: boolean;
  private readAt: number | null = null;
  private lastError: string | null = null;
  private examined = { queries: 0, runs: 0, detailed: 0 };

  constructor(private readonly d: TrackerDeps) {
    // With no file this is the first start: the runs that ended before it are recorded as seen, not written.
    this.primed = existsSync(d.statePath);
    if (this.primed) {
      const raw = JSON.parse(readFileSync(d.statePath, 'utf8')) as { seen?: number[] };
      for (const id of raw.seen ?? []) this.seen.add(id);
    }
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private async gh(path: string): Promise<Response> {
    const token = await this.d.token();
    return (this.d.fetchImpl ?? fetch)(`${GITHUB_API}/repos/${this.d.repo}${path}`, {
      headers: githubHeaders('reflex-jobs', token),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }

  /** One pass: read, detail new failures, write the entries for runs that ended. Never throws. */
  async tick(): Promise<void> {
    const examined = { queries: 0, runs: 0, detailed: 0 };
    try {
      const since = new Date(this.now() - KEEP_MS).toISOString().slice(0, 19);
      for (const q of QUERIES) {
        const created = q.startsWith('status=') ? '' : `&created=%3E%3D${since}`;
        const res = await this.gh(`/actions/runs?${q}${created}&per_page=100`);
        if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status} for the ${q} runs`);
        const body = (await res.json()) as { workflow_runs?: GhRun[] };
        if (!Array.isArray(body.workflow_runs)) throw new Error(`GitHub's ${q} answer holds no workflow_runs`);
        examined.queries += 1;
        for (const r of body.workflow_runs) {
          examined.runs += 1;
          if (LAB_WORKFLOWS.has(workflowOf(r))) this.runs.set(r.id, r);
        }
      }
      this.prune();
      examined.detailed = await this.detailFailures();
      await this.writeEnded();
      this.lastError = null;
    } catch (e) {
      this.lastError = (e as Error).message.slice(0, 200);
      this.d.log.error(`[Jobs] pass failed: ${this.lastError}`);
    }
    this.examined = examined;
    this.readAt = this.now();
  }

  /** Forget runs older than KEEP_MS, except one that has not ended. */
  private prune(): void {
    const cut = this.now() - KEEP_MS;
    for (const [id, r] of this.runs) {
      if (Date.parse(r.created_at) < cut && r.status === 'completed') {
        this.runs.delete(id);
        this.failed.delete(id);
      }
    }
  }

  private async detailFailures(): Promise<number> {
    let n = 0;
    for (const r of this.runs.values()) {
      if (n >= DETAIL_PER_PASS) break;
      if (stateOf(r, this.now()) !== 'failed' || this.failed.has(r.id)) continue;
      n += 1;
      const res = await this.gh(`/actions/runs/${r.id}/jobs?filter=latest&per_page=100`);
      if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status} for the jobs of run ${r.id}`);
      const jobs = ((await res.json()) as { jobs?: GhJob[] }).jobs ?? [];
      const job = jobs.find((j) => j.conclusion === 'failure') ?? jobs.find((j) => j.conclusion && j.conclusion !== 'success' && j.conclusion !== 'skipped');
      const step = job?.steps?.find((s) => s.conclusion === 'failure')?.name ?? null;
      this.failed.set(r.id, job ? { job: job.name.slice(0, 80), step: step ? step.slice(0, 80) : null } : { job: 'no failed job named', step: null });
    }
    return n;
  }

  /** One journal entry per run that ended since it was last seen. A failed run waits for its detail. */
  private async writeEnded(): Promise<void> {
    let changed = false;
    for (const r of [...this.runs.values()].sort((a, b) => a.id - b.id)) {
      const state = stateOf(r, this.now());
      if (!ENDED.has(state) || this.seen.has(r.id)) continue;
      if (!this.primed) {
        this.seen.add(r.id);
        changed = true;
        continue;
      }
      if (state === 'failed' && !this.failed.has(r.id)) continue;
      const job = this.toJob(r);
      if (!(await this.d.journal(endedText(job), endedTags(job)))) continue;
      this.seen.add(r.id);
      changed = true;
    }
    if (!this.primed) {
      this.primed = true;
      changed = true;
    }
    if (changed) this.save();
  }

  private save(): void {
    const seen = [...this.seen].sort((a, b) => b - a).slice(0, SEEN_MAX);
    this.seen = new Set(seen);
    const tmp = `${this.d.statePath}.tmp`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeSync(fd, JSON.stringify({ seen }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.d.statePath);
  }

  /** Request id to queue id, from the apply queue's state. An unreadable file names no queue; it never stops a pass. */
  private queueIds(): Map<string, string> {
    const out = new Map<string, string>();
    const p = this.d.queueStatePath;
    if (!p || !existsSync(p)) return out;
    try {
      const state = JSON.parse(readFileSync(p, 'utf8')) as Record<string, Record<string, { requestId?: string }>>;
      for (const [queue, steps] of Object.entries(state)) for (const s of Object.values(steps)) if (s.requestId) out.set(s.requestId, queue);
    } catch (e) {
      this.d.log.error(`[Jobs] the apply queue state is unreadable: ${(e as Error).message.slice(0, 120)}`);
    }
    return out;
  }

  private toJob(r: GhRun, queues: Map<string, string> = new Map()): Job {
    const now = this.now();
    const state = stateOf(r, now);
    const title = (r.display_title ?? r.name ?? '').slice(0, 160);
    const stamp = parseStamp(title);
    const end = ENDED.has(state) ? Date.parse(r.updated_at) : now;
    return {
      id: r.id,
      workflow: workflowOf(r),
      title,
      state,
      status: r.status,
      conclusion: r.conclusion,
      event: r.event,
      change: stamp.change,
      pet: stamp.pet,
      queue: stamp.request ? (queues.get(stamp.request) ?? null) : null,
      created: r.created_at,
      updated: r.updated_at,
      minutes: Math.max(0, Math.round((end - Date.parse(r.created_at)) / 60_000)),
      failed: this.failed.get(r.id) ?? null,
      url: r.html_url,
    };
  }

  snapshot(): JobsSnapshot {
    const queues = this.queueIds();
    const jobs = [...this.runs.values()].map((r) => this.toJob(r, queues)).sort((a, b) => b.id - a.id);
    const counts = { queued: 0, waiting: 0, running: 0, stale: 0, succeeded: 0, failed: 0, cancelled: 0, ended: 0 } as Record<JobState, number>;
    for (const j of jobs) counts[j.state] += 1;
    return {
      readAt: this.readAt === null ? null : new Date(this.readAt).toISOString(),
      lastError: this.lastError,
      examined: this.examined,
      counts,
      jobs,
    };
  }
}

/** The journal entry for an ended run. Titles, states and step names only, as GitHub shows them publicly. */
export function endedText(j: Job): string {
  const failed = j.failed ? ` Failed: ${j.failed.job}${j.failed.step ? `, step "${j.failed.step}"` : ''}.` : '';
  const owner = j.pet ? ` For ${j.pet}${j.change && j.change !== 'solo' ? ` on ${j.change}` : ''}${j.queue ? `, apply queue ${j.queue}` : ''}.` : ' It names no PET item.';
  return `Lab job ${j.state}: ${j.title} (${j.workflow}, ${j.minutes} min).${failed}${owner} ${j.url}`;
}

export function endedTags(j: Job): string[] {
  const tags = ['job-ended', `job-${j.state}`];
  if (j.pet) tags.push(j.pet.toLowerCase());
  if (j.change && j.change !== 'solo') tags.push(j.change.toLowerCase());
  return tags;
}

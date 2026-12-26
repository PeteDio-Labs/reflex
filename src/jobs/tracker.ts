/**
 * The lab job tracker (PET-1260's sibling, Pedro 2026-12-24): every lab run's state in one place.
 *
 * Once a minute it reads petedio-iac's lab runs from GitHub with the lab-action App, the same token the apply
 * queue uses. It keeps each run's state, the change and PET key from the run title, the apply-queue id, and,
 * for a failed run, the first failed job and step. `/v1/jobs` serves the list, and Pulse's `list_lab_jobs`
 * reads it, so one call answers "what is running, what waits, what failed".
 *
 * When a run ends, it writes one entry to the Hippocampus journal, tagged `job-ended` and with the run's PET
 * key and change, so the thread that owns the item reads it without polling.
 *
 * When a deploy fails, it also DMs Pedro once, through the hub (alert.ts). Nothing else here reaches Discord.
 *
 * ⚠ GITHUB IS THE SOURCE, NOT THE RUNNER. A runner that dies or a run that is cancelled cannot report its
 * own end. GitHub can, so nothing here waits on a runner to push. A run GitHub still calls `queued` past
 * STALE_MS, or `in_progress` past STALE_RUNNING_MS, is marked `stale`, which says "look", never "failed". A
 * tracked run that drops off every list is read by its id, so it never freezes in a stale state.
 *
 * ⚠ A FAILED READ IS AN ERROR, NEVER AN EMPTY LIST. `readAt` moves only on a pass that read every list, the
 * snapshot carries `lastError`, and the route refuses a tracker that has never read in full.
 *
 * ⚠ NO SECRET LEAVES. It keeps titles, states, times, job and step names and URLs, all of which GitHub shows
 * on the public repository's Actions page. It reads no log.
 */
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { GITHUB_API, githubHeaders } from '../vendors/github.js';
import { isDeploy, stoppedAlert, type Alert } from './alert.js';

const TIMEOUT_MS = 15_000;
/** Runs created this long ago are listed, and an ended run is kept this long after its end once its entry is written. */
export const KEEP_MS = 24 * 3_600_000;
/** GitHub calls a run queued this long after its last update: no runner took it. */
export const STALE_MS = 45 * 60_000;
/**
 * GitHub calls a run in_progress this long after its last update. `updated_at` moves only when a job changes state,
 * so one long apply would trip a short limit. A dead runner is failed by GitHub itself within minutes.
 */
export const STALE_RUNNING_MS = 3 * 3_600_000;
/** A run no list returned and GitHub has not touched for this long is dropped, entry written or not, and logged. */
const KEEP_UNFINISHED_MS = 3 * 24 * 3_600_000;
/** Tracked unfinished runs that no list returned, read one by one per pass. */
const REFRESH_PER_PASS = 10;
/** Pages read per workflow per pass. A lab workflow with more than 300 runs a day is not a lab workflow. */
const PAGES_MAX = 3;
/** Failed runs whose jobs are read per pass, so a burst of failures cannot spend the token's rate. */
const DETAIL_PER_PASS = 5;
/** Passes a failed run's jobs read is tried before its entry is written without the failed step. */
const JOBS_TRIES = 3;
/** A deploy that failed longer ago than this is old news: no DM, such as after a restart or a newly tracked workflow. */
export const ALERT_MAX_AGE_MS = 2 * 3_600_000;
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
  'deploy-backup-store.yml',
  'deploy-codex-248.yml',
  'deploy-metrics.yml',
  'deploy-minio-data.yml',
  'deploy-plane.yml',
  'deploy-staging-249.yml',
  'deploy-uptime-kuma.yml',
]);


export type JobState = 'queued' | 'waiting' | 'running' | 'stale' | 'succeeded' | 'failed' | 'cancelled' | 'ended';

export interface Job {
  id: number;
  /** GitHub's run attempt: a re-run keeps the id and raises this. */
  attempt: number;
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
  /** When the last pass that read every list finished, or null before the first. */
  readAt: string | null;
  /** The last pass's error, or null when it read every list. */
  lastError: string | null;
  /** Whether ended runs are written to the journal. `off` means no journal address is set. */
  journal: 'on' | 'off';
  /** What the last pass could not read without failing it, such as a lab workflow file that is gone. */
  warnings: string[];
  /** What the last pass examined. */
  examined: { queries: number; runs: number; refreshed: number; detailed: number };
  counts: Record<JobState, number>;
  jobs: Job[];
}

interface GhRun {
  id: number;
  run_attempt?: number;
  name?: string;
  path?: string;
  display_title?: string;
  head_commit?: { message?: string } | null;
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

export type JournalResult = boolean | 'refused';

export interface TrackerDeps {
  repo: string;
  token: () => Promise<string>;
  /**
   * Writes one journal entry. True: written. False: not written, so it is tried on the next pass. `refused`: the
   * journal refused the text itself (its secret scan), so the tracker writes the minimal entry instead. Null: no journal.
   */
  journal: ((text: string, tags: string[]) => Promise<JournalResult>) | null;
  /** DMs Pedro about a stopped deploy. False: not sent, so it is tried on the next pass. Null or unset: no DM. */
  alert?: ((a: Alert) => Promise<boolean>) | null;
  /** The tracker's own file: which ended runs it has written, and which failures it has sent. */
  statePath: string;
  /** The apply queue's state file, read only, to name the queue a run belongs to. Empty when there is none. */
  queueStatePath: string;
  log: { info: (m: string) => void; error: (m: string) => void };
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** `[CHG-0030 PET-1258]`, `[solo PET-1069 r1a2b]` or `[CHG-0028 PET-1248 q04641e97a6f9]` at the end of a title. */
const STAMP = /\[(CHG-\d{4,}|solo) (PET-\d+)(?: ([a-z0-9-]{1,40}))?\]\s*$/;

/**
 * The forms a push run's title takes, which carry no stamp: `... (PET-1076) (#1172)` from a squash merge, or
 * `PET-1015: ...`. A list such as `(PET-770, PET-771)` names its first item.
 */
const TRAILING_PET = /\((PET-\d+)(?:, ?PET-\d+)*\)(?: \(#\d+\))?\s*$/;
const LEADING_PET = /^(PET-\d+): /;

export function parseStamp(title: string): { change: string | null; pet: string | null; request: string | null } {
  const m = STAMP.exec(title);
  if (m) return { change: m[1] ?? null, pet: m[2] ?? null, request: m[3] ?? null };
  return { change: null, pet: TRAILING_PET.exec(title)?.[1] ?? LEADING_PET.exec(title)?.[1] ?? null, request: null };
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
      return now - Date.parse(r.updated_at) > STALE_RUNNING_MS ? 'stale' : 'running';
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
const attemptOf = (r: GhRun): number => r.run_attempt ?? 1;
/** One ended attempt: a re-run is a new end. */
const endKey = (r: GhRun): string => `${r.id}:${attemptOf(r)}`;
const ENDED: ReadonlySet<JobState> = new Set(['succeeded', 'failed', 'cancelled', 'ended']);

export class JobTracker {
  private runs = new Map<number, GhRun>();
  /** Keyed by endKey, so a re-run never shows the first attempt's failure. */
  private failed = new Map<string, { job: string; step: string | null }>();
  private seen = new Set<string>();
  /** Failed ends already sent or deliberately not sent. Apart from `seen`, so a journal outage never repeats a DM. */
  private alerted = new Set<string>();
  /** Ends whose DM did not go out yet, so one that ages out is logged. */
  private unsent = new Set<string>();
  private primed: boolean;
  private busy = false;
  /** When each unfinished run was last read by id, so the oldest goes first. */
  private refreshedAt = new Map<number, number>();
  /** Failed jobs reads per end, so a passing error is tried again and a lasting one ends. */
  private jobsTries = new Map<string, number>();
  private warnings: string[] = [];
  private readAt: number | null = null;
  private lastError: string | null = null;
  private examined = { queries: 0, runs: 0, refreshed: 0, detailed: 0 };

  constructor(private readonly d: TrackerDeps) {
    // With no file this is the first start: the runs that ended before it are recorded as seen, not written.
    this.primed = existsSync(d.statePath);
    if (this.primed) {
      const raw = JSON.parse(readFileSync(d.statePath, 'utf8')) as { seen?: string[]; alerted?: string[] };
      for (const key of raw.seen ?? []) this.seen.add(String(key));
      for (const key of raw.alerted ?? []) this.alerted.add(String(key));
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

  /** One pass: read, refresh, detail new failures, write the entries for runs that ended. Never throws, never overlaps. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    const examined = { queries: 0, runs: 0, refreshed: 0, detailed: 0 };
    try {
      const since = new Date(this.now() - KEEP_MS).toISOString().slice(0, 19);
      const listed = new Set<number>();
      // One list per lab workflow, so a busy workflow elsewhere in the repo never pushes a lab run off the page.
      const warnings: string[] = [];
      for (const wf of LAB_WORKFLOWS) await this.list(`/actions/workflows/${wf}/runs?created=%3E%3D${since}`, examined, listed, warnings);
      // A run that waits at a tap past a day, or a re-run of an old run, is still listed.
      for (const status of ['waiting', 'queued', 'in_progress']) await this.list(`/actions/runs?status=${status}`, examined, listed, warnings);
      this.warnings = warnings;
      examined.refreshed = await this.refreshUnlisted(listed);
      this.prune(listed);
      examined.detailed = await this.detailFailures();
      await this.alertStopped();
      await this.writeEnded();
      this.lastError = null;
      this.readAt = this.now();
    } catch (e) {
      this.lastError = (e as Error).message.slice(0, 200);
      this.d.log.error(`[Jobs] pass failed: ${this.lastError}`);
    } finally {
      this.examined = examined;
      this.busy = false;
    }
  }

  private async list(base: string, examined: JobsSnapshot['examined'], listed: Set<number>, warnings: string[]): Promise<void> {
    for (let page = 1; page <= PAGES_MAX; page++) {
      const res = await this.gh(`${base}${base.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      // A workflow file that is gone must not stop the other lists. The snapshot names it.
      if (res.status === 404 && base.startsWith('/actions/workflows/')) {
        warnings.push(`no workflow ${base.split('/')[3]} in the repository`);
        return;
      }
      if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status} for ${base.split('?')[0]}`);
      const body = (await res.json()) as { workflow_runs?: GhRun[]; total_count?: number };
      if (!Array.isArray(body.workflow_runs)) throw new Error(`GitHub's answer for ${base.split('?')[0]} holds no workflow_runs`);
      examined.queries += 1;
      for (const r of body.workflow_runs) {
        examined.runs += 1;
        // Pull request CI of a lab workflow (terraform validate) is not a lab job.
        if (!LAB_WORKFLOWS.has(workflowOf(r)) || r.event === 'pull_request') continue;
        this.runs.set(r.id, r);
        listed.add(r.id);
      }
      if (body.workflow_runs.length < 100 || page * 100 >= (body.total_count ?? 0)) return;
    }
  }

  /** A tracked run that has not ended and that no list returned is read by id, so it never freezes. */
  private async refreshUnlisted(listed: Set<number>): Promise<number> {
    const due = [...this.runs.values()]
      .filter((r) => r.status !== 'completed' && !listed.has(r.id))
      .sort((a, b) => (this.refreshedAt.get(a.id) ?? 0) - (this.refreshedAt.get(b.id) ?? 0))
      .slice(0, REFRESH_PER_PASS);
    for (const r of due) {
      this.refreshedAt.set(r.id, this.now());
      try {
        const res = await this.gh(`/actions/runs/${r.id}`);
        if (res.status === 404) {
          this.runs.delete(r.id);
          continue;
        }
        // One run that cannot be read now is read again later; it must not fail the pass.
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as GhRun;
        if (typeof body?.id !== 'number' || typeof body.status !== 'string') throw new Error('an answer that is not a run');
        this.runs.set(r.id, body);
      } catch (e) {
        this.d.log.error(`[Jobs] run ${r.id} could not be read: ${(e as Error).message.slice(0, 120)}`);
      }
    }
    return due.length;
  }

  /**
   * Forget an ended run a day after it ended, once its entry is written. Forget any run no list returned this pass
   * and GitHub has not touched for three days. Age from the last update, never the start, so a tap held for days
   * or a re-run of an old run is still written when it ends. A run a list returned is never forgotten.
   */
  private prune(listed: Set<number>): void {
    const now = this.now();
    for (const [id, r] of this.runs) {
      if (listed.has(id)) continue;
      const idle = now - Date.parse(r.updated_at);
      const written = r.status === 'completed' && this.seen.has(endKey(r));
      if (written && idle > KEEP_MS) this.runs.delete(id);
      else if (idle > KEEP_UNFINISHED_MS) {
        if (r.status === 'completed') this.d.log.error(`[Jobs] run ${r.id} dropped with its entry unwritten`);
        this.runs.delete(id);
      }
    }
    const live = new Set([...this.runs.values()].map(endKey));
    for (const key of this.failed.keys()) if (!live.has(key)) this.failed.delete(key);
    for (const key of this.jobsTries.keys()) if (!live.has(key)) this.jobsTries.delete(key);
    for (const id of this.refreshedAt.keys()) if (!this.runs.has(id)) this.refreshedAt.delete(id);
  }

  private async detailFailures(): Promise<number> {
    let n = 0;
    for (const r of this.runs.values()) {
      if (n >= DETAIL_PER_PASS) break;
      const key = endKey(r);
      if (stateOf(r, this.now()) !== 'failed' || this.failed.has(key)) continue;
      n += 1;
      let res: Response | null = null;
      let jobs: GhJob[] | null = null;
      try {
        res = await this.gh(`/actions/runs/${r.id}/attempts/${attemptOf(r)}/jobs?per_page=100`);
        if (res.ok) jobs = ((await res.json()) as { jobs?: GhJob[] }).jobs ?? [];
      } catch (e) {
        this.d.log.error(`[Jobs] the jobs of run ${r.id} could not be read: ${(e as Error).message.slice(0, 120)}`);
      }
      if (!jobs) {
        // A gone run is final. Anything else is tried again, up to JOBS_TRIES passes, then written without its step,
        // so one run's jobs never hold its entry, or any other, for long.
        const tries = (this.jobsTries.get(key) ?? 0) + 1;
        this.jobsTries.set(key, tries);
        const status = res && !res.ok ? res.status : 0;
        if (status === 404 || status === 410 || tries >= JOBS_TRIES) this.failed.set(key, { job: `jobs unreadable (HTTP ${status || 'no answer'})`, step: null });
        continue;
      }
      const job = jobs.find((j) => j.conclusion === 'failure') ?? jobs.find((j) => j.conclusion && j.conclusion !== 'success' && j.conclusion !== 'skipped');
      const step = job?.steps?.find((s) => s.conclusion === 'failure')?.name ?? null;
      this.failed.set(key, job ? { job: job.name.slice(0, 80), step: step ? step.slice(0, 80) : null } : { job: 'no failed job named', step: null });
    }
    return n;
  }

  /** One DM per deploy that failed. It does not depend on the journal. */
  private async alertStopped(): Promise<void> {
    if (!this.d.alert) return;
    let changed = false;
    for (const r of [...this.runs.values()].sort((a, b) => a.id - b.id)) {
      const key = endKey(r);
      if (stateOf(r, this.now()) !== 'failed' || this.alerted.has(key)) continue;
      const job = this.toJob(r);
      const old = !this.primed || this.now() - Date.parse(r.updated_at) > ALERT_MAX_AGE_MS;
      if (!old && isDeploy(job)) {
        // The failed step goes in the message, so a run waits for its detail.
        if (!this.failed.has(key)) continue;
        // GitHub lists approvals per run, not per attempt, so a re-run is never read as rejected.
        const rejected = attemptOf(r) === 1 && (await this.rejected(r.id));
        if (!rejected && !(await this.d.alert(stoppedAlert(job)))) {
          this.unsent.add(key);
          continue;
        }
      } else if (this.unsent.has(key)) {
        this.d.log.error(`[Jobs] the stopped-deploy message for run ${r.id} was never sent`);
      }
      this.unsent.delete(key);
      this.alerted.add(key);
      changed = true;
    }
    if (changed) this.save();
  }

  /** True when Pedro rejected the run's tap: he stopped it, so he needs no message. A failed read says false. */
  private async rejected(id: number): Promise<boolean> {
    try {
      const res = await this.gh(`/actions/runs/${id}/approvals`);
      if (!res.ok) return false;
      const body = (await res.json()) as Array<{ state?: string }>;
      return Array.isArray(body) && body.some((a) => a.state === 'rejected');
    } catch {
      return false;
    }
  }

  /** One journal entry per run that ended since it was last seen. A failed run waits for its detail. */
  private async writeEnded(): Promise<void> {
    let changed = false;
    for (const r of [...this.runs.values()].sort((a, b) => a.id - b.id)) {
      const state = stateOf(r, this.now());
      const key = endKey(r);
      if (!ENDED.has(state) || this.seen.has(key)) continue;
      // With no journal there is nowhere to write, and the snapshot says `journal: off`. Ends in that time are not
      // written later: a thread reads /v1/jobs for them.
      if (!this.primed || !this.d.journal) {
        this.seen.add(key);
        changed = true;
        continue;
      }
      if (state === 'failed' && !this.failed.has(key)) continue;
      const job = this.toJob(r);
      let wrote = await this.d.journal(endedText(job), endedTags(job));
      // The minimal entry holds fixed words, the state, the run id, the PET key and the change, which no scan refuses.
      if (wrote === 'refused') wrote = (await this.d.journal(minimalText(job), endedTags(job))) !== false;
      if (!wrote) continue;
      this.seen.add(key);
      changed = true;
    }
    if (!this.primed) {
      this.primed = true;
      changed = true;
    }
    if (changed) this.save();
  }

  private save(): void {
    // `primed` is read from the file's presence, so a save before the first full pass would skip that pass's seeding.
    if (!this.primed) return;
    const byId = (k: string) => Number(k.split(':')[0]);
    const seen = [...this.seen].sort((a, b) => byId(b) - byId(a)).slice(0, SEEN_MAX);
    this.seen = new Set(seen);
    const alerted = [...this.alerted].sort((a, b) => byId(b) - byId(a)).slice(0, SEEN_MAX);
    this.alerted = new Set(alerted);
    const tmp = `${this.d.statePath}.tmp`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeSync(fd, JSON.stringify({ seen, alerted }));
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
    let stamp = parseStamp(title);
    // GitHub cuts a long push title short, often through the PET key. The commit's first line is whole.
    if (!stamp.pet && r.event === 'push') stamp = parseStamp((r.head_commit?.message ?? '').split('\n', 1)[0] ?? '');
    const end = ENDED.has(state) ? Date.parse(r.updated_at) : now;
    return {
      id: r.id,
      attempt: attemptOf(r),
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
      failed: this.failed.get(endKey(r)) ?? null,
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
      journal: this.d.journal ? 'on' : 'off',
      warnings: this.warnings,
      examined: this.examined,
      counts,
      jobs,
    };
  }
}

/**
 * The journal's secret scan refuses a run of 48 or more characters from `[A-Za-z0-9+/_-]`, which a run URL or a
 * long playbook path is. A space after each slash keeps every such run short and the text readable.
 */
const SCAN_SAFE = (s: string): string =>
  s
    .replaceAll('/', '/ ')
    // A pinned action SHA in an unnamed step's name (`Run actions/checkout@<40 hex>`) reads as a secret too.
    .replace(/[A-Za-z0-9+]{24,}/g, (m) => (/\d/.test(m) && /[a-z]/i.test(m) ? `${m.slice(0, 10)}…` : m));

/** The entry written when the journal refuses the full one: nothing in it comes from a title or a step name. */
export function minimalText(j: Job): string {
  const owner = j.pet ? ` For ${j.pet}${j.change && j.change !== 'solo' ? ` on ${j.change}` : ''}.` : '';
  return `Lab job ${j.state}: petedio-iac run ${j.id}, attempt ${j.attempt}.${owner} The journal refused the full entry; read it with list_lab_jobs.`;
}

/**
 * The journal entry for an ended run. Titles, states and step names only, as GitHub shows them publicly. It names
 * the run by id, never by URL, because the journal refuses the URL as a credential-shaped run of characters.
 */
export function endedText(j: Job): string {
  const failed = j.failed ? ` Failed: ${j.failed.job}${j.failed.step ? `, step "${j.failed.step}"` : ''}.` : '';
  const owner = j.pet ? ` For ${j.pet}${j.change && j.change !== 'solo' ? ` on ${j.change}` : ''}${j.queue ? `, apply queue ${j.queue}` : ''}.` : ' It names no PET item.';
  const attempt = j.attempt > 1 ? `, attempt ${j.attempt}` : '';
  return SCAN_SAFE(`Lab job ${j.state}: ${j.title} (${j.workflow}${attempt}, ${j.minutes} min).${failed}${owner} petedio-iac run ${j.id}.`);
}

export function endedTags(j: Job): string[] {
  const tags = ['job-ended', `job-${j.state}`];
  if (j.pet) tags.push(j.pet.toLowerCase());
  if (j.change && j.change !== 'solo') tags.push(j.change.toLowerCase());
  return tags;
}

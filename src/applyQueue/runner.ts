/**
 * The apply queue (CHG-0028, PET-1248): when one lab apply finishes, start the next.
 *
 * ⚠ IT STARTS REQUESTS, NOT APPLIES. It dispatches only `playbook_apply` of lab-action.yml. That run's
 * `apply` job waits on the lab-write environment, which only Pedro approves. It sends him one message
 * when a run reaches that wait, never while the run is queued, and one when the queue has waited 30 minutes
 * behind another run. A halted or stuck queue is not his to fix, so it goes to the journal and the log.
 *
 * ⚠ A RUN AT ITS TAP BLOCKS ONLY ITS OWN QUEUE AND TARGET. It holds no runner, and lab-action.yml
 * groups its apply job by target, so another target's run cannot cancel it. A run that is queued or
 * running still holds everything, and one target never has two unfinished runs.
 *
 * ⚠ ONE STEP, ONE DISPATCH. The record is written to disk before the request leaves, and a step with a
 * record is never dispatched again. A request whose answer was lost is found by its run title, and one
 * that never appears halts the queue. A halted queue stays halted; a retry is a new queue id.
 *
 * ⚠ IT READS GITHUB, NOT `lab.events`. The run ledger writes after a run ends, so only GitHub can say
 * that a run waits for a tap now.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { GITHUB_API, githubHeaders } from '../vendors/github.js';
import { parseQueues, stepKey, type Queue, type QueueStep } from './queue.js';

const TIMEOUT_MS = 15_000;
/** A dispatched run shows in the list within seconds. Past this, the queue halts rather than guess. */
const APPEAR_MS = 10 * 60_000;
const KEEP_QUEUES = 100;
/** A pass that keeps failing this long is reported, once until a pass succeeds. */
const STUCK_MS = 10 * 60_000;
/** Waiting on someone else's run this long is told to him: it may sit at a tap nobody knows about. */
const HELD_MS = 30 * 60_000;
/** The petedio-iac workflows that apply to the lab or AWS behind the lab-write tap. */
const LAB_WRITE = new Set(['lab-action.yml', 'aws-apply.yml', 'vault-config-apply.yml', 'vault-config-protected-apply.yml', 'deploy-offsite-watchdog.yml']);
/** Targets lab-action.yml keeps in the `lab-write` group with the other apply workflows. Keep the two lists the same. */
const SHARED_GROUP = new Set([
  'base/patch-guests.yml',
  'base/apt-hygiene.yml',
  'base/configure-timezone.yml',
  'proxmox/restart-guests.yml',
  'proxmox/configure-storage-nodes.yml',
  'proxmox/configure-pve03-gpu.yml',
  'proxmox/configure-decoy-net.yml',
]);
const APPLY_TITLE = /^lab-action playbook_apply (\S+) \[/;
/** True when a run sits, or would sit, in the `lab-write` group. */
const inSharedGroup = (r: { path?: string; display_title?: string }): boolean =>
  !r.path?.includes('lab-action.yml') || SHARED_GROUP.has(APPLY_TITLE.exec(r.display_title ?? '')?.[1] ?? '');
/** lab-action runs that apply nothing. */
const READ_ONLY = /^lab-action (lab_verify|lab_updates|lab_probe|repo_vars|playbook_check) /;

export interface ApplyQueueSettings {
  repo: string;
  workflow: string;
  queueUrl: string;
  statePath: string;
}

export interface ApplyQueueDeps {
  settings: ApplyQueueSettings;
  token: () => Promise<string>;
  /** A message to the owner. Only for something he has to act on. */
  notify: (text: string) => Promise<void>;
  /** A failure for a thread to read. False means it was not written, so it is tried again. */
  report: (text: string) => Promise<boolean>;
  log: { info: (m: string) => void; error: (m: string) => void };
  fetchImpl?: typeof fetch;
  now?: () => number;
  nonce?: () => string;
}

interface StepRecord {
  state: 'started' | 'done' | 'failed';
  requestId: string;
  at: number;
  runId?: number;
  url?: string;
  /** Why it failed, in words for the report. */
  why?: string;
  /** Set once the tap message or the failure report was delivered. */
  told?: 'tap' | 'failed';
  label: string;
  /** The run's title, so it is found even after its queue left the file. */
  title: string;
}

type State = Record<string, Record<string, StepRecord>>;

interface Run {
  id: number;
  html_url: string;
  status: string;
  conclusion: string | null;
  display_title?: string;
  path?: string;
}

export const runTitle = (q: Queue, s: QueueStep, requestId: string): string => `lab-action playbook_apply ${s.target} [${q.change} ${s.pet} ${requestId}]`;

export class ApplyQueueRunner {
  private state: State = {};
  private busy = false;
  private seen = '';
  private stuck: { since: number; told: boolean } | null = null;
  private held: { id: number; since: number; told: boolean } | null = null;

  constructor(private readonly d: ApplyQueueDeps) {
    this.load();
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /** A state file that exists and cannot be read stops the runner: starting empty would dispatch finished steps again. */
  private load(): void {
    const p = this.d.settings.statePath;
    if (existsSync(p)) this.state = JSON.parse(readFileSync(p, 'utf8')) as State;
  }

  /** Throws when the file cannot be written, so no request leaves without its record. */
  private save(inFile?: ReadonlySet<string>): void {
    const p = this.d.settings.statePath;
    // Without the file's ids nothing is forgotten.
    const ids = inFile ? Object.keys(this.state) : [];
    // Only a queue that left the file and has nothing in flight is forgotten, oldest first.
    const gone = ids.filter((id) => !inFile!.has(id) && !Object.values(this.state[id]!).some((r) => r.state === 'started'));
    for (const id of gone.slice(0, Math.max(0, ids.length - KEEP_QUEUES))) delete this.state[id];
    // Synced before the rename, so a power loss never leaves a cut-off file.
    const fd = openSync(`${p}.tmp`, 'w');
    try {
      writeSync(fd, JSON.stringify(this.state));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(`${p}.tmp`, p);
  }

  private async gh(path: string, init: RequestInit = {}): Promise<Response> {
    return (this.d.fetchImpl ?? fetch)(`${GITHUB_API}/repos/${this.d.settings.repo}${path}`, {
      ...init,
      headers: { ...githubHeaders('pete-bot', await this.d.token()), 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }

  /** The queues on `main`, or an empty list when the file does not exist. Anything else unreadable throws. */
  private async queues(): Promise<Queue[]> {
    const res = await (this.d.fetchImpl ?? fetch)(this.d.settings.queueUrl, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status !== 404 && !res.ok) throw new Error(`the queue file answered HTTP ${res.status}`);
    const queues = res.status === 404 ? [] : parseQueues(await res.text());
    const seen = res.status === 404 ? 'no queue file' : `${queues.length} queues, ${queues.reduce((n, q) => n + q.steps.length, 0)} steps`;
    if (seen !== this.seen) this.d.log.info(`[ApplyQueue] read ${seen}`);
    this.seen = seen;
    return queues;
  }

  /** One pass. Safe to call often: a second pass while one runs does nothing. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.pass();
      this.stuck = null;
    } catch (e) {
      await this.tellStuck((e as Error).message);
      throw e;
    } finally {
      this.busy = false;
    }
  }

  private async tellStuck(why: string): Promise<void> {
    this.stuck ??= { since: this.now(), told: false };
    if (this.stuck.told || this.now() - this.stuck.since < STUCK_MS) return;
    // The pass's own error is what gets logged; an unwritten report is tried again next pass.
    this.stuck.told = await this.d.report(`Apply queue is stuck: ${why}`);
  }

  /** Settle what is in flight, then start at most one step. The file is read second, so a bad file never loses a run. */
  private async pass(): Promise<void> {
    await this.tellFailures();
    let inFlight = false;
    let stuckPending = false;
    for (const rec of Object.values(this.state).flatMap((records) => Object.values(records))) {
      if (rec.state !== 'started') continue;
      const status = await this.settle(rec);
      if ((rec.state as string) === 'started' && status !== 'waiting') inFlight = true;
      if ((rec.state as string) === 'started' && status === 'pending') stuckPending = true;
    }
    await this.tellFailures();
    const queues = await this.queues();
    // Never a second apply while one is queued or running, whatever the file now says.
    if (inFlight) {
      // Our own run sits behind one that waits at its tap, so say which, after the usual wait.
      const holder = stuckPending ? (await this.unfinishedApplies()).find((r) => r.status === 'waiting' && inSharedGroup(r)) : undefined;
      if (holder) await this.holdFor(holder);
      return;
    }
    let unfinished: Run[] | undefined;
    for (const q of queues) {
      const records = Object.hasOwn(this.state, q.id) ? this.state[q.id]! : {};
      // Any failed record halts the queue, a step since edited away included.
      if (Object.values(records).some((r) => r.state === 'failed')) continue;
      // A started step that reached here waits at its tap, so its whole queue waits, however the file was edited.
      if (Object.values(records).some((r) => r.state === 'started')) continue;
      const next = q.steps.find((s) => records[stepKey(s)]?.state !== 'done');
      if (!next) continue;
      unfinished ??= await this.unfinishedApplies();
      const busy = unfinished.find((r) => r.status === 'queued' || r.status === 'in_progress');
      if (busy) return this.holdFor(busy);
      this.held = null;
      // A second run for one target could cancel the first, or apply an older commit after a newer one.
      if (unfinished.some((r) => APPLY_TITLE.exec(r.display_title ?? '')?.[1] === next.target)) continue;
      // The same holds for the whole `lab-write` group, which keeps only one pending run.
      if (SHARED_GROUP.has(next.target) && unfinished.some(inSharedGroup)) continue;
      this.state[q.id] = records;
      await this.dispatch(q, next, records, new Set(queues.map((x) => x.id)));
      break;
    }
    await this.tellFailures();
  }

  /** Every unfinished run that applies, or waits to apply, oldest first. A run may appear once per status it was read in. */
  private async unfinishedApplies(): Promise<Run[]> {
    const found: Run[] = [];
    // A run cycles through these: in_progress (its check), waiting (the tap), queued or pending, in_progress. The other
    // three are read again after in_progress, so a run that moves between two reads is still seen.
    for (const status of ['queued', 'pending', 'waiting', 'in_progress', 'waiting', 'queued', 'pending']) {
      const res = await this.gh(`/actions/runs?status=${status}&per_page=100`);
      if (!res.ok) throw new Error(`reading ${status} runs answered HTTP ${res.status}`);
      const runs = ((await res.json()) as { workflow_runs?: Run[] }).workflow_runs;
      if (!runs) throw new Error(`reading ${status} runs returned no list`);
      // The list was asked for by status, so that status holds even where an entry omits or lags it.
      found.push(...runs.filter((r) => LAB_WRITE.has(r.path?.split('/').pop()?.split('@')[0] ?? '') && !READ_ONLY.test(r.display_title ?? '')).map((r) => ({ ...r, status })));
    }
    return found.sort((a, b) => a.id - b.id);
  }

  private async holdFor(run: Run): Promise<void> {
    if (this.held?.id !== run.id) {
      this.held = { id: run.id, since: this.now(), told: false };
      this.d.log.info(`[ApplyQueue] waiting behind run ${run.id}`);
    }
    if (this.held.told || this.now() - this.held.since < HELD_MS) return;
    const ask = run.status === 'waiting' ? 'Tap or cancel it' : 'Check or cancel it';
    await this.d.notify(`Apply queue is waiting behind another run. ${ask}:\n${run.html_url}`);
    this.held.told = true;
  }

  /** The run's status, or nothing when there is no run to wait on. */
  private async settle(rec: StepRecord): Promise<string | undefined> {
    const res = await this.gh(rec.runId ? `/actions/runs/${rec.runId}` : `/actions/workflows/${this.d.settings.workflow}/runs?event=workflow_dispatch&per_page=100`);
    if (rec.runId && res.status === 404) {
      this.fail(rec, 'its run was deleted on GitHub');
      return;
    }
    if (!res.ok) throw new Error(`reading a run answered HTTP ${res.status}`);
    const body = (await res.json()) as Run & { workflow_runs?: Run[] };
    const run = rec.runId ? body : body.workflow_runs?.find((r) => r.display_title === rec.title);
    if (!run) {
      if (this.now() - rec.at > APPEAR_MS) this.fail(rec, 'its run never appeared on GitHub');
      return;
    }
    if (rec.runId !== run.id) {
      rec.runId = run.id;
      rec.url = run.html_url;
      this.save();
    }
    if (run.status === 'completed') {
      if (run.conclusion !== 'success') {
        this.fail(rec, `the run ended ${run.conclusion ?? 'with no result'}`);
        return;
      }
      rec.state = 'done';
      this.save();
      this.d.log.info(`[ApplyQueue] ${rec.label} finished`);
    } else if (run.status === 'waiting' && rec.told !== 'tap') {
      await this.d.notify(`Tap needed: ${rec.label}\n${run.html_url}`);
      rec.told = 'tap';
      this.save();
    }
    return run.status;
  }

  private async dispatch(q: Queue, s: QueueStep, records: Record<string, StepRecord>, inFile: ReadonlySet<string>): Promise<void> {
    const requestId = `q${(this.d.nonce ?? (() => randomBytes(6).toString('hex')))()}`;
    const rec: StepRecord = { state: 'started', requestId, at: this.now(), label: `${s.target} for ${q.change} ${s.pet} (queue ${q.id})`, title: runTitle(q, s, requestId) };
    // Mint the token first: a mint that fails leaves no record, so the next pass tries again.
    await this.d.token();
    records[stepKey(s)] = rec;
    try {
      this.save(inFile);
    } catch (e) {
      delete records[stepKey(s)];
      throw e;
    }
    const inputs = { action: 'playbook_apply', target: s.target, args: s.args, change_id: q.change, pet: s.pet, request_id: requestId };
    const res = await this.gh(`/actions/workflows/${this.d.settings.workflow}/dispatches`, { method: 'POST', body: JSON.stringify({ ref: 'main', inputs }) });
    // A 4xx is a refusal. A 5xx or a lost answer may have started the run, so the title lookup decides.
    if (res.status >= 400 && res.status < 500) return this.fail(rec, `GitHub refused the start with HTTP ${res.status}`);
    this.d.log.info(`[ApplyQueue] started ${rec.label}, HTTP ${res.status}`);
  }

  private fail(rec: StepRecord, why: string): void {
    rec.state = 'failed';
    rec.why = why;
    this.save();
    this.d.log.error(`[ApplyQueue] halted at ${rec.label}: ${why}`);
  }

  /** Kept apart from the step, so a report that was not written is tried again after the queue has halted. */
  private async tellFailures(): Promise<void> {
    for (const records of Object.values(this.state)) {
      for (const rec of Object.values(records)) {
        if (rec.state !== 'failed' || rec.told === 'failed') continue;
        if (!(await this.d.report(`Apply queue halted: ${rec.label}\n${rec.why}${rec.runId ? `\nrun ${rec.runId}` : ''}`))) continue;
        rec.told = 'failed';
        this.save();
      }
    }
  }
}

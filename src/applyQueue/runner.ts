/**
 * The apply queue (CHG-0028, PET-1248): when one lab apply finishes, start the next.
 *
 * ⚠ IT STARTS REQUESTS, NOT APPLIES. It dispatches only `playbook_apply` of lab-action.yml. That run's
 * `apply` job waits on the lab-write environment, which only Pedro approves. It sends him one message
 * when a run reaches that wait, never while the run is queued, and one when a queue halts.
 *
 * ⚠ ONE STEP, ONE DISPATCH. The record is written to disk before the request leaves, and a step with a
 * record is never dispatched again. A request whose answer was lost is found by its run title, and one
 * that never appears halts the queue. A halted queue stays halted; a retry is a new queue id.
 *
 * ⚠ IT READS GITHUB, NOT `lab.events`. The run ledger writes after a run ends, so only GitHub can say
 * that a run waits for a tap now.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { GITHUB_API, githubHeaders } from '../vendors/github.js';
import { parseQueues, stepKey, type Queue, type QueueStep } from './queue.js';

const TIMEOUT_MS = 15_000;
/** A dispatched run shows in the list within seconds. Past this, the queue halts rather than guess. */
const APPEAR_MS = 10 * 60_000;
const KEEP_QUEUES = 100;

export interface ApplyQueueSettings {
  repo: string;
  workflow: string;
  queueUrl: string;
  statePath: string;
}

export interface ApplyQueueDeps {
  settings: ApplyQueueSettings;
  token: () => Promise<string>;
  notify: (text: string) => Promise<void>;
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
  /** Why it failed, in words Pedro reads. */
  why?: string;
  /** Set once the message for this state reached him. */
  told?: 'tap' | 'failed';
  label: string;
}

type State = Record<string, Record<string, StepRecord>>;

interface Run {
  id: number;
  html_url: string;
  status: string;
  conclusion: string | null;
  display_title?: string;
}

export const runTitle = (q: Queue, s: QueueStep, requestId: string): string => `lab-action playbook_apply ${s.target} [${q.change} ${s.pet} ${requestId}]`;

export class ApplyQueueRunner {
  private state: State = {};
  private busy = false;
  private seen = '';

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
  private save(): void {
    const p = this.d.settings.statePath;
    const ids = Object.keys(this.state);
    for (const id of ids.slice(0, Math.max(0, ids.length - KEEP_QUEUES))) delete this.state[id];
    writeFileSync(`${p}.tmp`, JSON.stringify(this.state));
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
      await this.tellFailures();
      for (const q of await this.queues()) {
        const records = (this.state[q.id] ??= {});
        if (q.steps.some((s) => records[stepKey(s)]?.state === 'failed')) continue;
        const next = q.steps.find((s) => records[stepKey(s)]?.state !== 'done');
        if (!next) continue;
        // One queue moves at a time, so two applies never wait on each other.
        await this.advance(q, next, records);
        break;
      }
      await this.tellFailures();
    } finally {
      this.busy = false;
    }
  }

  private async advance(q: Queue, s: QueueStep, records: Record<string, StepRecord>): Promise<void> {
    const rec = records[stepKey(s)];
    if (!rec) return this.dispatch(q, s, records);
    const run = await this.find(q, s, rec);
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
      if (run.conclusion !== 'success') return this.fail(rec, `the run ended ${run.conclusion ?? 'with no result'}`);
      rec.state = 'done';
      this.save();
      this.d.log.info(`[ApplyQueue] ${rec.label} finished`);
      const after = q.steps.find((x) => records[stepKey(x)]?.state !== 'done');
      if (after) await this.advance(q, after, records);
    } else if (run.status === 'waiting' && rec.told !== 'tap') {
      await this.d.notify(`Tap needed: ${rec.label}\n${run.html_url}`);
      rec.told = 'tap';
      this.save();
    }
  }

  private async dispatch(q: Queue, s: QueueStep, records: Record<string, StepRecord>): Promise<void> {
    const requestId = `q${(this.d.nonce ?? (() => randomBytes(6).toString('hex')))()}`;
    const rec: StepRecord = { state: 'started', requestId, at: this.now(), label: `${s.target} for ${q.change} ${s.pet} (queue ${q.id})` };
    // Mint the token first: a mint that fails leaves no record, so the next pass tries again.
    await this.d.token();
    records[stepKey(s)] = rec;
    try {
      this.save();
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

  private async find(q: Queue, s: QueueStep, rec: StepRecord): Promise<Run | null> {
    const res = await this.gh(rec.runId ? `/actions/runs/${rec.runId}` : `/actions/workflows/${this.d.settings.workflow}/runs?event=workflow_dispatch&per_page=100`);
    if (!res.ok) throw new Error(`reading the run answered HTTP ${res.status}`);
    const body = (await res.json()) as Run & { workflow_runs?: Run[] };
    if (rec.runId) return body;
    return body.workflow_runs?.find((r) => r.display_title === runTitle(q, s, rec.requestId)) ?? null;
  }

  private fail(rec: StepRecord, why: string): void {
    rec.state = 'failed';
    rec.why = why;
    this.save();
    this.d.log.error(`[ApplyQueue] halted at ${rec.label}: ${why}`);
  }

  /** Kept apart from the step, so a message that did not send is tried again after the queue has halted. */
  private async tellFailures(): Promise<void> {
    for (const records of Object.values(this.state)) {
      for (const rec of Object.values(records)) {
        if (rec.state !== 'failed' || rec.told === 'failed') continue;
        await this.d.notify(`Apply queue halted: ${rec.label}\n${rec.why}${rec.url ? `\n${rec.url}` : ''}`);
        rec.told = 'failed';
        this.save();
      }
    }
  }
}

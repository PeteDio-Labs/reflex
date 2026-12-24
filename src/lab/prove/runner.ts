/**
 * Runs a check, keeps its last outcome, and records it in the Claude journal, so a proof receipt can be read
 * back by someone other than the session that ran it.
 */
import { randomBytes } from 'node:crypto';
import { SERVICES, type Check, type Outcome, type Service } from './types.js';

export interface RunnerDeps {
  checks: Record<Service, Check>;
  /** Appends one journal line. Absent means outcomes are kept in memory only. */
  record?: (line: string) => Promise<unknown>;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
  now?: () => Date;
  /** How long a call waits before it answers `running`. The MCP door cannot hold a request for long. */
  waitMs?: number;
}

export type Answer = Outcome | { service: Service; verdict: 'running' | 'never_run' };

export class ProveRunner {
  private running = new Map<Service, Promise<Outcome>>();
  private finished = new Map<Service, Outcome>();
  constructor(private deps: RunnerDeps) {}

  last(service: Service): Answer {
    if (this.running.has(service)) return { service, verdict: 'running' };
    return this.finished.get(service) ?? { service, verdict: 'never_run' };
  }

  /** Starts the check, or joins the run in progress, and waits for it up to `waitMs`. */
  async run(service: Service): Promise<Answer> {
    let p = this.running.get(service);
    if (!p) {
      p = this.execute(service).finally(() => this.running.delete(service));
      this.running.set(service, p);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<Answer>((resolve) => {
      timer = setTimeout(() => resolve({ service, verdict: 'running' }), this.deps.waitMs ?? 80_000);
    });
    try {
      return await Promise.race([p, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async execute(service: Service): Promise<Outcome> {
    const ranAt = (this.deps.now?.() ?? new Date()).toISOString();
    let outcome: Outcome;
    try {
      const r = await this.deps.checks[service]();
      if ('notRun' in r) outcome = { service, verdict: 'not_run', steps: [{ name: 'the check can run', ok: false, saw: r.notRun }], ranAt };
      else outcome = { service, verdict: r.length > 0 && r.every((s) => s.ok) ? 'pass' : 'fail', steps: r, ranAt };
    } catch (err) {
      outcome = { service, verdict: 'fail', steps: [{ name: 'the check ran', ok: false, saw: (err as Error).message.slice(0, 200) }], ranAt };
    }
    const held = outcome.steps.filter((s) => s.ok).length;
    const run = randomBytes(4).toString('hex');
    const line = `prove:${service} ${outcome.verdict} run=${run} ${held}/${outcome.steps.length} at ${ranAt}`;
    if (outcome.verdict === 'pass') outcome.proof = line;
    this.deps.log?.('prove check', { service, verdict: outcome.verdict, steps: outcome.steps.length, held, run });
    if (outcome.verdict !== 'not_run') {
      try {
        if (!this.deps.record) throw new Error('no journal is configured');
        await this.deps.record(line);
      } catch (err) {
        // A receipt nobody can read back is not proof.
        this.deps.log?.('prove check not recorded', { level: 'error', service, run, error: (err as Error).message });
        delete outcome.proof;
        outcome.steps.push({ name: 'the result is recorded in the journal', ok: false, saw: 'the journal write failed, so this run gives no receipt' });
        outcome.verdict = 'fail';
      }
    }
    this.finished.set(service, outcome);
    return outcome;
  }
}

export { SERVICES };

/**
 * Prove-it checks (PET prove-it): each one does what a person would do with a service and says what it saw.
 *
 * ⚠ A CHECK PASSES ONLY WHEN EVERY STEP RAN AND HELD. A step that could not run is a failed step, never a skipped
 * one, and a check with no steps is not a pass. `not_run` is its own verdict: the check is not wired up, so
 * nothing about the service was proven either way.
 */
export const SERVICES = ['recall', 'reflex', 'planner', 'media', 'backups', 'vault', 'site', 'memory', 'models', 'tracker', 'telemetry', 'signin'] as const;
export type Service = (typeof SERVICES)[number];

export interface Step {
  name: string;
  ok: boolean;
  /** What the step read. Counts, refs and states only: no token and no model text. */
  saw: string;
}

export type Verdict = 'pass' | 'fail' | 'not_run';

export interface Outcome {
  service: Service;
  verdict: Verdict;
  steps: Step[];
  ranAt: string;
  /** Paste into a `close` intent's proof. Only a pass has one. */
  proof?: string;
}

/** A check returns its steps, or says why it did not run at all. */
export type Check = () => Promise<Step[] | { notRun: string }>;

/** Run one step. A throw is a failed step that carries the reason. */
export async function step(steps: Step[], name: string, fn: () => Promise<{ ok: boolean; saw: string }>): Promise<boolean> {
  try {
    const r = await fn();
    steps.push({ name, ...r });
    return r.ok;
  } catch (err) {
    steps.push({ name, ok: false, saw: `could not run: ${(err as Error).message.slice(0, 200)}` });
    return false;
  }
}

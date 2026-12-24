/**
 * Starts the job tracker. It runs when the lab-action App is set, the same as the apply queue, so it takes no
 * new credential. `JOB_TRACKER=off` stops it. Its state file sits beside the apply queue's.
 */
import { dirname, join } from 'node:path';
import { mintRestartToken, restartCardConfigured } from '../clients/labAction.js';
import { config } from '../config.js';
import { applyQueueStatePath, type ApplyQueueEnv } from '../applyQueue/index.js';
import { logger } from '../utils/index.js';
import { JobTracker } from './tracker.js';

export interface JobTrackerEnv extends ApplyQueueEnv {
  JOB_TRACKER?: string;
}

let tracker: JobTracker | null = null;

/** The running tracker, or null when it is off. */
export const jobTracker = (): JobTracker | null => tracker;

/** The journal write for an ended run. With no address the log is the only record, and the run counts as written. */
export function journalWriter(env: JobTrackerEnv, fetchImpl: typeof fetch = fetch): (text: string, tags: string[]) => Promise<boolean> {
  const baseUrl = (env.DESK_LEDGER_URL ?? '').trim();
  const token = (env.DESK_LEDGER_TOKEN ?? '').trim();
  return async (text, tags) => {
    logger.info(`[Jobs] ${tags.join(' ')}`);
    if (!baseUrl || !token) return true;
    try {
      const res = await fetchImpl(new URL('/v1/journal', baseUrl).toString(), {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text: text.slice(0, 1_500), tags }),
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) logger.error(`[Jobs] the journal answered HTTP ${res.status}`);
      // 422 refuses the entry itself, so a retry would repeat for ever.
      return res.ok || res.status === 422;
    } catch (e) {
      logger.error(`[Jobs] the journal write failed: ${(e as Error).message.slice(0, 160)}`);
      return false;
    }
  };
}

export function startJobTracker(env: JobTrackerEnv = process.env as JobTrackerEnv): void {
  if ((env.JOB_TRACKER || '').trim().toLowerCase() === 'off') return void logger.info('[Jobs] off (JOB_TRACKER=off)');
  const queueStatePath = applyQueueStatePath(env);
  if (!restartCardConfigured() || !queueStatePath) return void logger.warn('[Jobs] off: it needs the lab-action App and a state path');
  try {
    tracker = new JobTracker({
      repo: config.labAction.repo,
      token: () => mintRestartToken(),
      journal: journalWriter(env),
      statePath: join(dirname(queueStatePath), 'job-tracker.json'),
      queueStatePath,
      log: logger,
    });
  } catch (e) {
    return void logger.error(`[Jobs] off: the state file cannot be read: ${(e as Error).message.slice(0, 160)}`);
  }
  const t = tracker;
  void t.tick();
  setInterval(() => void t.tick(), 60_000);
  logger.info('[Jobs] on');
}

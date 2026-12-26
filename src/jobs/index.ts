/**
 * Starts the job tracker. It runs when the lab-action App is set, the same as the apply queue, so it takes no
 * new credential. `JOB_TRACKER=off` stops it. Its state file sits beside the apply queue's.
 */
import { dirname, join } from 'node:path';
import { mintRestartToken, restartCardConfigured } from '../clients/labAction.js';
import { config } from '../config.js';
import { applyQueueStatePath, type ApplyQueueEnv } from '../applyQueue/index.js';
import { logger } from '../utils/index.js';
import { hubAlerter } from './alert.js';
import { getDeskGithub } from '../desk/index.js';
import { RepoDeploys } from './repoDeploys.js';
import { ALERT_MAX_AGE_MS, JobTracker, type JournalResult } from './tracker.js';

export interface JobTrackerEnv extends ApplyQueueEnv {
  JOB_TRACKER?: string;
}

let tracker: JobTracker | null = null;

/** The running tracker, or null when it is off. */
export const jobTracker = (): JobTracker | null => tracker;

/** The journal write for an ended run, or null with no journal address: the snapshot then says `journal: off`. */
export function journalWriter(env: JobTrackerEnv, fetchImpl: typeof fetch = fetch): ((text: string, tags: string[]) => Promise<JournalResult>) | null {
  const baseUrl = (env.DESK_LEDGER_URL ?? '').trim();
  const token = (env.DESK_LEDGER_TOKEN ?? '').trim();
  if (!baseUrl || !token) {
    logger.warn('[Jobs] no journal: DESK_LEDGER_URL or DESK_LEDGER_TOKEN is unset, so no thread hears an ended run');
    return null;
  }
  return async (text, tags) => {
    logger.info(`[Jobs] ${tags.join(' ')}`);
    try {
      const res = await fetchImpl(new URL('/v1/journal', baseUrl).toString(), {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text: text.slice(0, 1_500), tags }),
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) logger.error(`[Jobs] the journal answered HTTP ${res.status}`);
      // 422 refuses the text itself, so the same text would be refused for ever; the tracker writes a minimal entry.
      if (res.status === 422) return 'refused';
      return res.ok;
    } catch (e) {
      logger.error(`[Jobs] the journal write failed: ${(e as Error).message.slice(0, 160)}`);
      return false;
    }
  };
}

/** The stopped-deploy DM goes to this process's own hub, so it gets an ID, a record and the repeat gate. */
export function alertSender() {
  const { enabled, port, notifyToken } = config.httpServer;
  if (!enabled || !notifyToken) {
    logger.warn('[Jobs] no stopped-deploy DM: the HTTP server is off or NOTIFY_BEARER_TOKEN is unset');
    return null;
  }
  return hubAlerter(`http://127.0.0.1:${port}/v1/post`, notifyToken, logger);
}

/** Every five minutes: about 35 reads a pass on the merge desk's hourly limit. */
function startRepoDeploys(stateDir: string): void {
  const alert = alertSender();
  if (!alert) return;
  try {
    const watch = new RepoDeploys({
      org: config.labAction.repo.split('/')[0]!,
      github: getDeskGithub,
      alert,
      statePath: join(stateDir, 'repo-deploys.json'),
      maxAgeMs: ALERT_MAX_AGE_MS,
      log: logger,
    });
    const tick = (): void => void watch.tick().catch((e: Error) => logger.error(`[Deploys] pass failed: ${e.message.slice(0, 160)}`));
    tick();
    setInterval(tick, 5 * 60_000);
  } catch (e) {
    logger.error(`[Deploys] off: the state file cannot be read: ${(e as Error).message.slice(0, 160)}`);
  }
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
      alert: alertSender(),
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
  startRepoDeploys(dirname(queueStatePath));
}

/**
 * Starts the apply queue (PET-1248). It runs when the lab-action App is set, which the restart card
 * already needs, so it takes no new credential. `APPLY_QUEUE=off` stops it. It does nothing until
 * petedio-iac `main` holds an `apply-queue.json`.
 */
import { dirname, join } from 'node:path';
import { MessageFlags, type Client, type DMChannel } from 'discord.js';
import { mintRestartToken, restartCardConfigured } from '../clients/labAction.js';
import { config } from '../config.js';
import { logger } from '../utils/index.js';
import { journalReport } from './report.js';
import { ApplyQueueRunner } from './runner.js';

export interface ApplyQueueEnv {
  APPLY_QUEUE?: string;
  APPLY_QUEUE_STATE_PATH?: string;
  DESK_LEDGER_URL?: string;
  DESK_LEDGER_TOKEN?: string;
  WINDOWS_STATE_PATH?: string;
}

/** The state file sits beside the window dispatcher's unless named, so no host edit is needed. */
export function applyQueueStatePath(env: ApplyQueueEnv): string {
  const own = env.APPLY_QUEUE_STATE_PATH?.trim();
  if (own) return own;
  const windows = env.WINDOWS_STATE_PATH?.trim();
  return windows ? join(dirname(windows), 'apply-queue.json') : '';
}

export function startApplyQueue(client: Client, ownerUserId: string, env: ApplyQueueEnv = process.env as ApplyQueueEnv): void {
  if ((env.APPLY_QUEUE || '').trim().toLowerCase() === 'off') return void logger.info('[ApplyQueue] off (APPLY_QUEUE=off)');
  const statePath = applyQueueStatePath(env);
  if (!restartCardConfigured() || !statePath) return void logger.warn('[ApplyQueue] off: it needs the lab-action App and a state path');
  const { repo, workflow } = config.labAction;
  const notify = async (text: string): Promise<void> => {
    const user = await client.users.fetch(ownerUserId);
    const dm = (await user.createDM()) as DMChannel;
    await dm.send({ content: text, allowedMentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds });
  };
  const report = journalReport({ baseUrl: (env.DESK_LEDGER_URL ?? '').trim(), token: (env.DESK_LEDGER_TOKEN ?? '').trim(), log: logger });
  let runner: ApplyQueueRunner;
  try {
    runner = new ApplyQueueRunner({
      settings: { repo, workflow, statePath, queueUrl: `https://raw.githubusercontent.com/${repo}/main/apply-queue.json` },
      token: () => mintRestartToken(),
      log: logger,
      notify,
      report,
    });
  } catch (e) {
    const why = `the state file cannot be read: ${(e as Error).message}`;
    return void report(`Apply queue is off: ${why}`);
  }
  setInterval(() => void runner.tick().catch((e: Error) => logger.error(`[ApplyQueue] pass failed: ${e.message}`)), 60_000);
  logger.info('[ApplyQueue] on');
}

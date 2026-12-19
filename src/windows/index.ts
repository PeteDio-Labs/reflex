/**
 * Starts the patch window dispatcher (PET-1032). It runs whenever a token is present, because a
 * flag to turn on would be a host edit. WINDOWS_DISPATCH=off stops it. Merge this only after the
 * Vault role `lab-window-dispatch` is applied: until then a dispatched run cannot sign in.
 */
import { MessageFlags, type Client, type DMChannel } from 'discord.js';
import { logger } from '../utils/index.js';
import { WindowRunner, type WindowSettings } from './runner.js';

export interface WindowsEnv {
  WINDOWS_DISPATCH?: string;
  WINDOWS_TOKEN?: string;
  GITHUB_KEYS_TOKEN?: string;
  WINDOWS_REPO?: string;
  WINDOWS_WORKFLOW?: string;
  WINDOWS_STATE_PATH?: string;
}

export type WindowsState = { state: 'off' } | { state: 'misconfigured'; reason: string } | { state: 'ready'; settings: WindowSettings };

export function loadWindowSettings(env: WindowsEnv): WindowsState {
  if ((env.WINDOWS_DISPATCH ?? '').trim().toLowerCase() === 'off') return { state: 'off' };
  const token = (env.WINDOWS_TOKEN ?? env.GITHUB_KEYS_TOKEN ?? '').trim();
  if (!token) return { state: 'off' };
  const repo = (env.WINDOWS_REPO ?? 'PeteDio-Labs/petedio-iac').trim();
  const workflow = (env.WINDOWS_WORKFLOW ?? 'lab-window.yml').trim();
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo) || !/^[A-Za-z0-9._-]+\.ya?ml$/.test(workflow)) {
    return { state: 'misconfigured', reason: 'WINDOWS_REPO or WINDOWS_WORKFLOW is not a repository and a workflow file name' };
  }
  return { state: 'ready', settings: { token, repo, workflow, statePath: (env.WINDOWS_STATE_PATH ?? '').trim() } };
}

export function startWindows(client: Client, ownerUserId: string, env: WindowsEnv = process.env as WindowsEnv): void {
  const s = loadWindowSettings(env);
  if (s.state === 'off') {
    logger.info('[Windows] The patch window dispatcher is off (WINDOWS_DISPATCH=off, or no token)');
    return;
  }
  if (s.state === 'misconfigured') {
    logger.error(`[Windows] The patch window dispatcher is off because it is misconfigured: ${s.reason}`);
    return;
  }
  const runner = new WindowRunner({
    settings: s.settings,
    log: logger,
    notify: async (text) => {
      const user = await client.users.fetch(ownerUserId);
      const dm = (await user.createDM()) as DMChannel;
      await dm.send({ content: text, allowedMentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds });
    },
  });
  setInterval(() => void runner.tick().catch((e: Error) => logger.error(`[Windows] tick failed: ${e.message}`)), 30_000);
  logger.info('[Windows] The patch window dispatcher is on: apps and platform Saturday, plex Monday');
}

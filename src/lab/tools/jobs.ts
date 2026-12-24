/**
 * list_lab_jobs: every lab run of the last day and its state, from Reflex's /v1/jobs (the job tracker).
 *
 * One read answers what is running, what waits at a tap, what failed and at which step, and which PET item
 * and change each run serves. Reflex reads the runs from GitHub once a minute, so the list lags by up to a
 * minute. `stale` means GitHub still calls the run unfinished long past its last update: look at the run.
 *
 * ⚠ A list the tracker could not read is an error, never an empty list. The result carries `readAt` and
 * `lastError`, so a caller sees how old the list is.
 */
import { z } from 'zod';
import { fetchWithTimeout, LabToolError, type LabTool } from './types.js';

export interface JobsToolConfig {
  /** Reflex's /v1/jobs, such as http://127.0.0.1:3015/v1/jobs */
  url: string;
  /** LAB_ASK_TOKEN, the bearer /v1/jobs takes. */
  token: string;
  fetch?: typeof fetch;
}

const STATE = z.enum(['queued', 'waiting', 'running', 'stale', 'succeeded', 'failed', 'cancelled', 'ended']);

export function listJobsTool(cfg: JobsToolConfig): LabTool {
  const input = z.object({
    state: z.array(STATE).max(8).optional().describe('Only runs in these states, such as ["failed", "waiting"]. Omit for every run.'),
    pet: z
      .string()
      .regex(/^PET-\d+$/)
      .optional()
      .describe('Only runs stamped with this PET key, such as PET-1258.'),
    limit: z.number().int().min(1).max(100).default(30).describe('The most runs to return, newest first.'),
  });
  return {
    name: 'list_lab_jobs',
    aliases: ['lab_jobs'],
    description:
      "Every petedio-iac lab run of the last day (lab-action, lab-window, terraform applies, keys, Vault and AWS applies) and its state: " +
      'queued, waiting (at a lab-write tap), running, stale (unfinished long past its last update), succeeded, failed, cancelled or ended. ' +
      'Each run carries its change, PET key, apply-queue id, minutes, and for a failed run the failed job and step. Read from GitHub by Reflex once a minute.',
    input,
    async run({ state, pet, limit }: z.infer<typeof input>) {
      const url = new URL(cfg.url);
      if (state?.length) url.searchParams.set('state', state.join(','));
      // The PET filter runs here, after the cut, so ask for the most and cut again.
      url.searchParams.set('limit', String(pet ? 100 : limit));
      const res = await fetchWithTimeout(cfg.fetch ?? fetch, url.toString(), { method: 'GET', headers: { authorization: `Bearer ${cfg.token}` } }, 8_000, 'reflex /v1/jobs');
      let body: { error?: string; detail?: string; readAt?: string; lastError?: string | null; examined?: unknown; counts?: unknown; matched?: number; jobs?: Array<{ pet: string | null }> };
      try {
        body = (await res.json()) as typeof body;
      } catch {
        throw new LabToolError(`reflex /v1/jobs answered HTTP ${res.status} with a body that is not JSON`);
      }
      if (!res.ok) throw new LabToolError(`reflex /v1/jobs answered HTTP ${res.status}: ${body.error ?? ''} ${body.detail ?? ''}`.trim().slice(0, 300));
      if (!Array.isArray(body.jobs)) throw new LabToolError('reflex /v1/jobs carries no jobs list');
      const jobs = pet ? body.jobs.filter((j) => j.pet === pet).slice(0, limit) : body.jobs;
      return {
        source: `reflex /v1/jobs at ${cfg.url}, read from GitHub at ${body.readAt ?? 'unknown'}`,
        data: { readAt: body.readAt ?? null, lastError: body.lastError ?? null, examined: body.examined ?? null, counts: body.counts ?? null, matched: pet ? jobs.length : (body.matched ?? jobs.length), jobs },
      };
    },
  };
}

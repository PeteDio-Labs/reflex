/**
 * Backups: every running guest has a copy newer than the limit. The limit covers the weekly jobs.
 * A copy that exists is not a proven restore.
 */
import { readBackups, type ProxmoxClient } from '../tools/proxmox.js';
import { step, type Check, type Step } from './types.js';

export const MAX_AGE_DAYS = 8;

export function backupsCheck(pve: Pick<ProxmoxClient, 'get' | 'guests'>, ignoreVmids: readonly number[], now: () => Date = () => new Date()): Check {
  return async () => {
    const steps: Step[] = [];
    await step(steps, `every running guest has a copy from the last ${MAX_AGE_DAYS} days`, async () => {
      const running = (await pve.guests()).filter((g) => g.status === 'running' && !ignoreVmids.includes(g.vmid));
      const newest = new Map((await readBackups(pve, now())).guests.map((r) => [r.guest, r]));
      const cutoff = now().getTime() - MAX_AGE_DAYS * 86_400_000;
      const stale = running.filter((g) => {
        const at = newest.get(g.name || String(g.vmid))?.lastGood;
        return !at || Date.parse(at) < cutoff;
      });
      return { ok: running.length > 0 && stale.length === 0, saw: `${running.length} running guests, ${stale.length} without one${stale.length ? `: ${stale.map((g) => `${g.vmid} ${g.name}`).join(', ').slice(0, 200)}` : ''}` };
    });
    return steps;
  };
}

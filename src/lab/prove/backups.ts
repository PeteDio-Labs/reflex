/**
 * Backups: every running guest has a copy newer than the limit. The limit covers the weekly jobs.
 * A copy that exists is not a proven restore.
 */
import { readBackups, type ProxmoxClient } from '../tools/proxmox.js';
import { step, type Check, type Step } from './types.js';

export const MAX_AGE_DAYS = 8;

/**
 * Guests no backup job takes, on purpose. The reasons are in petedio-iac
 * `roles/backup-store/defaults/main.yml`: the decoys are rebuilt from code, and Vault (223) is
 * covered by its own raft snapshots. 244 and 247 are not here, because a weekly job takes them.
 */
export const NOT_BACKED_UP: readonly number[] = [210, 211, 212, 213, 214, 215, 216, 217, 218, 223];

export function backupsCheck(pve: Pick<ProxmoxClient, 'get' | 'guests'>, ignoreVmids: readonly number[], now: () => Date = () => new Date()): Check {
  return async () => {
    const steps: Step[] = [];
    const skip = new Set([...NOT_BACKED_UP, ...ignoreVmids]);
    await step(steps, `every running guest has a copy from the last ${MAX_AGE_DAYS} days`, async () => {
      const all = await pve.guests();
      // A guest on a node that stopped answering reads `unknown`. It must not drop out of the count.
      const unknown = all.filter((g) => g.status === 'unknown' && !skip.has(g.vmid));
      const running = all.filter((g) => g.status === 'running' && !skip.has(g.vmid));
      // Rows come back keyed by name, so the VMID goes in as the name: two guests can share one.
      const report = await readBackups({ get: pve.get.bind(pve), guests: async () => running.map((g) => ({ ...g, name: String(g.vmid) })) }, now());
      const newest = new Map(report.guests.map((r) => [r.guest, r.lastGood]));
      const cutoff = now().getTime() - MAX_AGE_DAYS * 86_400_000;
      const stale = running.filter((g) => {
        const at = newest.get(String(g.vmid));
        return !at || Date.parse(at) < cutoff;
      });
      const list = (gs: typeof all) => (gs.length ? `: ${gs.map((g) => `${g.vmid} ${g.name}`).join(', ').slice(0, 200)}` : '');
      return {
        ok: running.length > 0 && stale.length === 0 && unknown.length === 0,
        saw: `${running.length} running guests, ${stale.length} without one${list(stale)}${unknown.length ? `; ${unknown.length} in an unknown state${list(unknown)}` : ''}`,
      };
    });
    return steps;
  };
}

/**
 * Backups: each node's `backup-health` run said the night's archives are on the share (petedio-iac
 * `roles/backup-store`), read from its Uptime Kuma push monitor.
 *
 * ⚠ DO NOT COUNT BACKUP VOLUMES THROUGH THE PROXMOX API. Lab-agent's token is read-only, and Proxmox hides
 * backup volumes from it, so every guest reads as having none (seen live 2026-12-24).
 *
 * pve01 has a job and no health monitor, so its guests are not covered. A copy is not a proven restore.
 */
import { readKuma, type KumaConfig } from '../tools/kuma.js';
import { step, type Check, type Step } from './types.js';

export const BACKUP_MONITORS = ['backups-pve02', 'backups-pve03'] as const;
/** The run is daily, and the monitor itself goes down after 26 hours without a push. */
export const MAX_AGE_HOURS = 26;

export function backupsCheck(kuma: KumaConfig, now: () => Date = () => new Date()): Check {
  return async () => {
    const steps: Step[] = [];
    await step(steps, `pve02 and pve03 reported their archives on the share within ${MAX_AGE_HOURS} hours`, async () => {
      const monitors = await readKuma(kuma);
      const bad: string[] = [];
      const seen = BACKUP_MONITORS.map((name) => {
        const m = monitors.find((x) => x.name === name);
        if (!m) {
          bad.push(`${name} is not on the status page`);
          return null;
        }
        // Kuma writes UTC without saying so.
        const at = m.lastBeat ? Date.parse(`${m.lastBeat.replace(' ', 'T')}Z`) : NaN;
        if (m.status !== 'up') bad.push(`${name} is ${m.status}${m.message ? `: ${m.message.slice(0, 100)}` : ''}`);
        else if (!(now().getTime() - at <= MAX_AGE_HOURS * 3_600_000)) bad.push(`${name} last reported ${m.lastBeat ?? 'never'}`);
        return `${name} ${m.status}, last ${m.lastBeat ?? 'never'} UTC`;
      }).filter(Boolean);
      return { ok: bad.length === 0, saw: (bad.length ? bad : seen).join('; ') };
    });
    return steps;
  };
}

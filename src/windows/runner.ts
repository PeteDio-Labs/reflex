/**
 * Dispatches lab-window.yml at each patch slot (PET-1032).
 *
 * ⚠ THE TOKEN CAN START A WORKFLOW IN petedio-iac, AND THAT IS ALL THIS CODE ASKS OF IT. It names one
 * workflow and one of three slots, never a batch or a host. lab-window.yml re-checks the slot
 * against the clock, runs only from main and signs in as its own Vault role, so a dispatch outside
 * a slot patches nothing.
 *
 * ⚠ A SLOT FIRES ONCE. A dispatch that GitHub accepted counts as fired, so a restart inside the
 * grace window never patches twice. A dispatch that failed is tried again on the next tick until the
 * grace ends, and then the owner is told once. Silence never means it ran: the Tuesday watch in the
 * workflow still reports a batch with no patched run in 8 days.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dueWindows, missedWindows, type WindowSlot } from './schedule.js';

export interface WindowSettings {
  token: string;
  repo: string;
  workflow: string;
  statePath: string;
}

export interface WindowDeps {
  settings: WindowSettings;
  fetchImpl?: typeof fetch;
  notify: (text: string) => Promise<void>;
  log: { info: (m: string) => void; error: (m: string) => void };
  now?: () => Date;
}

const SLOT_RE = /^(apps|platform|plex)$/;

export class WindowRunner {
  private fired = new Set<string>();
  private told = new Set<string>();
  private busy = false;

  constructor(private readonly d: WindowDeps) {
    this.load();
  }

  private load(): void {
    const p = this.d.settings.statePath;
    if (!p || !existsSync(p)) return;
    try {
      const j = JSON.parse(readFileSync(p, 'utf8')) as { fired?: string[]; told?: string[] };
      this.fired = new Set(j.fired ?? []);
      this.told = new Set(j.told ?? []);
    } catch {
      this.d.log.error('[Windows] The state file could not be read; starting with none fired');
    }
  }

  private save(): void {
    const p = this.d.settings.statePath;
    if (!p) return;
    // Keep the last 60 keys, about 20 weeks at three slots a week. A key is a date and a slot, so the file stays small.
    const keep = (s: Set<string>): string[] => [...s].sort().slice(-60);
    try {
      // Write a temporary file and rename it, so a crash never leaves a cut-off file that reads as "none fired".
      const tmp = `${p}.tmp`;
      writeFileSync(tmp, JSON.stringify({ fired: keep(this.fired), told: keep(this.told) }));
      renameSync(tmp, p);
    } catch (e) {
      this.d.log.error(`[Windows] The state file could not be written: ${(e as Error).message}`);
    }
  }

  async dispatch(slot: WindowSlot): Promise<void> {
    if (!SLOT_RE.test(slot)) throw new Error('unknown slot');
    const { repo, workflow, token } = this.d.settings;
    const res = await (this.d.fetchImpl ?? fetch)(`https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'pete-bot',
      },
      body: JSON.stringify({ ref: 'main', inputs: { slot } }),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status !== 204 && res.status !== 200) {
      const body = await res.text().catch(() => '');
      throw new Error(`GitHub answered HTTP ${res.status} ${body.slice(0, 120)}`.trim());
    }
  }

  /** True when GitHub shows a dispatch run for this slot started in the last 15 minutes. Used only after a
   * dispatch whose answer never arrived, so a timeout cannot start the slot twice. */
  async dispatchRunExists(slot: WindowSlot, at: Date): Promise<boolean> {
    const { repo, workflow, token } = this.d.settings;
    try {
      const res = await (this.d.fetchImpl ?? fetch)(`https://api.github.com/repos/${repo}/actions/workflows/${workflow}/runs?event=workflow_dispatch&per_page=10`, {
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'pete-bot' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) return false;
      const j = (await res.json()) as { workflow_runs?: Array<{ display_title?: string; created_at?: string }> };
      return (j.workflow_runs ?? []).some(
        (r) => r.display_title === `lab-window dispatch ${slot}` && r.created_at && at.getTime() - new Date(r.created_at).getTime() < 15 * 60_000,
      );
    } catch {
      return false;
    }
  }

  /** One tick. Safe to call every 30 seconds. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const at = (this.d.now ?? (() => new Date()))();
      for (const w of dueWindows(at, this.fired)) {
        try {
          await this.dispatch(w.slot);
          this.fired.add(w.key);
          this.save();
          this.d.log.info(`[Windows] Dispatched ${w.slot} ${w.minutesLate} minute(s) after its slot`);
        } catch (e) {
          this.d.log.error(`[Windows] Dispatch of ${w.slot} failed: ${(e as Error).message}`);
          // No HTTP answer means GitHub may have accepted it. Look for the run before the next tick tries again.
          if (!/^GitHub answered HTTP/.test((e as Error).message) && (await this.dispatchRunExists(w.slot, at))) {
            this.fired.add(w.key);
            this.save();
            this.d.log.info(`[Windows] ${w.slot} was dispatched although the answer was lost; counted as fired`);
          }
        }
      }
      for (const w of missedWindows(at, this.fired)) {
        if (this.told.has(w.key)) continue;
        // Mark it told only after the DM went out, so a failed DM is tried again until the miss window closes.
        try {
          await this.d.notify(
            `The ${w.slot} patch window was not started: no dispatch to GitHub succeeded in ${w.minutesLate} minutes (it failed, or Reflex was down). The schedule backup patches nothing when it starts late.`,
          );
          this.told.add(w.key);
          this.save();
        } catch (e) {
          this.d.log.error(`[Windows] The miss could not be sent: ${(e as Error).message}`);
        }
      }
    } finally {
      this.busy = false;
    }
  }
}

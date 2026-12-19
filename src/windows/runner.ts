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
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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
    // Keep a week of keys. A key is a date and a slot, so the file stays small.
    const keep = (s: Set<string>): string[] => [...s].sort().slice(-60);
    try {
      writeFileSync(p, JSON.stringify({ fired: keep(this.fired), told: keep(this.told) }));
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
        }
      }
      for (const w of missedWindows(at, this.fired)) {
        if (this.told.has(w.key)) continue;
        this.told.add(w.key);
        this.save();
        await this.d
          .notify(`The ${w.slot} patch window was not started: the dispatch to GitHub failed for ${w.minutesLate} minutes. The schedule backup may still start it late and refuse.`)
          .catch((e: Error) => this.d.log.error(`[Windows] The miss could not be sent: ${e.message}`));
      }
    } finally {
      this.busy = false;
    }
  }
}

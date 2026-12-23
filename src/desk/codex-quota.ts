/**
 * What the last Codex runs say about the allowance (CHG-0024, PET-1214). A run the gate refuses on
 * quota marks Codex blocked, with the window and each window's used % and reset time as codex-quota
 * printed them. The next run that finishes clears it, because a finished run proves the allowance
 * came back. The state lives in memory: after a restart it reads `unknown`, never `ok`.
 *
 * ⚠ `unknown` IS NOT `ok`. Before any run this process has seen, nothing says whether Codex has quota.
 */
import { parseQuota } from './review-requests.js';
import type { CodexRun } from './codex-usage.js';
import { usageResult } from './codex-usage.js';

export interface CodexQuotaState {
  state: 'ok' | 'blocked' | 'unknown';
  /** When the run that set this state finished. */
  at: string | null;
  /** The window codex-quota named, such as `5-hour` or `weekly`. */
  blockedBy: string | null;
  /** codex-quota's per-window lines, with used % and the reset time in ET. */
  limits: string[];
  /** Runs this process has seen since it started. */
  runsSeen: number;
}

/** /health is public, so only a line of exactly codex-quota's shape passes, and the window is one of two words. */
const LIMIT_LINE = /^(5-hour|weekly): [\d.]{1,6}% used, limit [\d.]{1,6}%, resets [A-Za-z0-9:, -]{1,40}( \((ok|over)\))?( \[(primary|secondary)\])?$/;
const WINDOWS = new Set(['5-hour', 'weekly']);
/** The longest window is a week. A reset read as further off than this is a misread, so it holds nothing. */
const MAX_HOLD_MS = 8 * 24 * 60 * 60 * 1000;

/** codex-quota prints `resets 2026-12-26 04:58 PM ET`, or `... 21:58 UTC` on a host with no time zone data. */
function resetAt(line: string): number | null {
  const m = /resets (\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d)(?: (AM|PM))? (ET|UTC)\b/.exec(line);
  if (!m) return null;
  const [, y, mo, d, h, min, half, zone] = m;
  const hour = half ? (Number(h) % 12) + (half === 'PM' ? 12 : 0) : Number(h);
  const wall = Date.UTC(Number(y), Number(mo) - 1, Number(d), hour, Number(min));
  if (zone === 'UTC') return wall;
  const name = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', timeZoneName: 'shortOffset' })
    .formatToParts(wall).find((p) => p.type === 'timeZoneName')?.value;
  const offset = Number(name?.replace('GMT', ''));
  return Number.isFinite(offset) ? wall - offset * 3_600_000 : null;
}

/** When every window that refused the run has reset, from the run's output. Null when the output does not say. */
export function blockedUntil(tail: string, now: number): number | null {
  const lines = tail.split('\n').map((l) => l.trim());
  const blocked = lines.find((l) => l.startsWith('BLOCKED BY:'))?.slice('BLOCKED BY:'.length).split(',').map((w) => w.trim()) ?? [];
  const resets = blocked.map((w) => resetAt(lines.find((l) => l.startsWith(`${w}:`)) ?? ''));
  if (!resets.length || resets.some((r) => r === null)) return null;
  const until = Math.max(...(resets as number[]));
  return until > now && until - now <= MAX_HOLD_MS ? until : null;
}
/** A refusal on quota says so with one of these. A bare mention of `codex-quota` does not count. */
const REFUSED = /rate_limit_reached|^BLOCKED BY:/m;

export class CodexQuotaWatch {
  private s: CodexQuotaState = { state: 'unknown', at: null, blockedBy: null, limits: [], runsSeen: 0 };

  private until: number | null = null;
  private released: number;

  /** A restart counts as a release: the hold is in memory, so held heads ask once more. */
  constructor(private readonly now: () => Date = () => new Date()) {
    this.released = now().getTime();
  }

  /** A head held before this time may ask again (epoch ms). */
  releasedAt(): number {
    return this.released;
  }

  /** While Codex is out of quota, the reset time (ISO): the queue runs nothing before it. Null otherwise. */
  heldUntil(): string | null {
    return this.until !== null && this.now().getTime() < this.until ? new Date(this.until).toISOString() : null;
  }

  /** Review again, or a free reset spent early: the next call goes to Codex and finds out. */
  release(): void {
    this.until = null;
    this.released = this.now().getTime();
  }

  note(run: Pick<CodexRun, 'exitCode' | 'tail'>): void {
    // Stricter than usageResult: a failure that only mentions codex-quota is not a quota refusal.
    const result = usageResult(run) === 'rate_limited' && REFUSED.test(run.tail) ? 'rate_limited' : usageResult(run) === 'ok' ? 'ok' : 'other';
    const at = this.now().toISOString();
    const runsSeen = this.s.runsSeen + 1;
    if (result === 'rate_limited') {
      const q = parseQuota(run.tail);
      const blockedBy = q.blockedBy && WINDOWS.has(q.blockedBy) ? q.blockedBy : null;
      this.until = blockedUntil(run.tail, this.now().getTime());
      this.s = { state: 'blocked', at, blockedBy, limits: q.limits.filter((l) => LIMIT_LINE.test(l)).slice(0, 6), runsSeen };
    } else if (result === 'ok') {
      if (this.until !== null) this.release();
      this.s = { state: 'ok', at, blockedBy: null, limits: [], runsSeen };
    } else {
      // An ssh failure or a timeout says nothing about the allowance, so a blocked state stays blocked.
      this.s = { ...this.s, runsSeen };
    }
  }

  /**
   * How many reviews the desk may ask Codex for on its own in one poll (CHG-0024): 3 normally, 0 while a blocked
   * Codex was refused too recently, and 1 as a probe once enough time has passed. The wait is a day when the weekly
   * window blocks it and three hours otherwise, so the block clears itself after the reset with no restart. A refused
   * run stamps `at`, so probes are spaced from the last refusal.
   */
  autoQueueBudget(): number {
    if (this.s.state !== 'blocked' || !this.s.at) return 3;
    const waitMs = (this.s.blockedBy === 'weekly' ? 24 : 3) * 60 * 60 * 1000;
    return this.now().getTime() - Date.parse(this.s.at) >= waitMs ? 1 : 0;
  }

  snapshot(): CodexQuotaState {
    return { ...this.s, limits: [...this.s.limits] };
  }
}

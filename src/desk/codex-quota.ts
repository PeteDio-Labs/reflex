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

export class CodexQuotaWatch {
  private s: CodexQuotaState = { state: 'unknown', at: null, blockedBy: null, limits: [], runsSeen: 0 };

  constructor(private readonly now: () => Date = () => new Date()) {}

  note(run: Pick<CodexRun, 'exitCode' | 'tail'>): void {
    const result = usageResult(run);
    const at = this.now().toISOString();
    const runsSeen = this.s.runsSeen + 1;
    if (result === 'rate_limited') {
      const q = parseQuota(run.tail);
      this.s = { state: 'blocked', at, blockedBy: q.blockedBy ?? null, limits: q.limits.slice(0, 6), runsSeen };
    } else if (result === 'ok') {
      this.s = { state: 'ok', at, blockedBy: null, limits: [], runsSeen };
    } else {
      // An ssh failure or a timeout says nothing about the allowance, so a blocked state stays blocked.
      this.s = { ...this.s, runsSeen };
    }
  }

  snapshot(): CodexQuotaState {
    return { ...this.s, limits: [...this.s.limits] };
  }
}

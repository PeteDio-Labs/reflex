/**
 * Reports each Codex run to Thalamus as an audit record (CHG-0024, PET-1214), so monitoring that reads
 * Thalamus sees a model call that ran on 248. The desk reports, not 248: codex-248 stays locked to the
 * internet and holds no Thalamus token. The record carries a model name, an effort, seconds and a result,
 * never a prompt, a finding or a token count.
 */
import type { GatewaySettings } from '../clients/llmGateway.js';
import type { Effort } from './codex.js';

export interface CodexRun {
  repo: string;
  pr: number;
  effort: Effort;
  startedAt: number;
  seconds: number;
  exitCode: number | null;
  tail: string;
}

export type UsageResult = 'ok' | 'error' | 'timeout' | 'rate_limited';

export function usageResult(r: Pick<CodexRun, 'exitCode' | 'tail'>): UsageResult {
  if (r.exitCode === 0) return 'ok';
  if (/rate_limit_reached|codex-quota/.test(r.tail)) return 'rate_limited';
  return r.exitCode === null ? 'timeout' : 'error';
}

export interface UsageLog {
  warn(m: string): void;
}

/** Off (returns undefined) unless Thalamus is configured. A failed report is logged and never changes the review. */
export function codexUsageReporter(gateway: GatewaySettings | null, log: UsageLog, fetchImpl: typeof fetch = fetch): ((r: CodexRun) => void) | undefined {
  if (!gateway) return undefined;
  return (r) => {
    const body = {
      caller: 'codex-review',
      model: 'codex',
      effort: r.effort,
      seconds: Math.min(7200, Math.max(0, r.seconds)),
      result: usageResult(r),
      // The repo and PR make the id stable per run; the start time keeps two runs of one PR apart.
      requestId: `${r.repo}-${r.pr}-${r.startedAt}`.slice(0, 100),
    };
    void fetchImpl(`${gateway.url}/v1/record`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${gateway.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    })
      .then((res) => {
        if (!res.ok) log.warn(`codex usage record: Thalamus answered ${res.status}`);
      })
      .catch((err) => log.warn(`codex usage record: ${err instanceof Error ? err.name : 'failed'}`));
  };
}

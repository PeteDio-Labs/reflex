/**
 * Where a halted or stuck apply queue is written: the Hippocampus journal, tagged `apply-queue`, which the
 * coordinator and threads read. It reuses the review ledger's address and token (`DESK_LEDGER_URL`,
 * `DESK_LEDGER_TOKEN`), so no host edit is needed. With no address the log is the only record.
 */
export interface ReportConfig {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
  log: { error(m: string): void };
}

export function journalReport(cfg: ReportConfig): (text: string) => Promise<boolean> {
  return async (text) => {
    cfg.log.error(`[ApplyQueue] ${text.replaceAll('\n', ' | ')}`);
    if (!cfg.baseUrl || !cfg.token) return true;
    try {
      const res = await (cfg.fetch ?? fetch)(new URL('/v1/journal', cfg.baseUrl).toString(), {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text, tags: ['apply-queue'] }),
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) cfg.log.error(`[ApplyQueue] the journal answered HTTP ${res.status}`);
      // 422 refuses the text itself, so a retry would repeat for ever; the line above is logged. Anything else can clear.
      return res.ok || res.status === 422;
    } catch (e) {
      cfg.log.error(`[ApplyQueue] the journal write failed: ${(e as Error).message.slice(0, 160)}`);
      return false;
    }
  };
}

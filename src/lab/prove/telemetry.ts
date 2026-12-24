/** Telemetry: Prometheus reaches its targets, and the hub's own log lines are arriving in Loki. */
import { fetchWithTimeout } from '../tools/types.js';
import { queryRange, type LokiConfig } from '../tools/loki.js';
import type { PrometheusConfig } from '../tools/metrics.js';
import { step, type Check, type Step } from './types.js';

export const LOG_MINUTES = 30;
/** Scraped but allowed to be off: PETE-AI (petedio-iac `prometheus_optional_jobs`). */
export const OPTIONAL_JOBS: readonly string[] = ['gpu-laptop'];
/** Each is asked for on its own, so one unit's lines cannot stand in for the other's. lab-agent runs this check. */
export const UNITS = ['pete-bot.service', 'lab-agent.service'] as const;

export function telemetryCheck(prometheus: PrometheusConfig | null, loki: LokiConfig | null): Check {
  return async () => {
    if (!prometheus || !loki) return { notRun: 'LAB_PROMETHEUS_URL or LAB_LOKI_URL is not set' };
    const steps: Step[] = [];
    await step(steps, 'every Prometheus target answers', async () => {
      const url = new URL('/api/v1/query', prometheus.baseUrl);
      url.searchParams.set('query', 'up');
      const res = await fetchWithTimeout(prometheus.fetch ?? fetch, url.toString(), { redirect: 'error' }, 15_000, 'Prometheus');
      const body = (await res.json()) as { status?: string; data?: { result?: Array<{ metric?: Record<string, string>; value?: [number, string] }> } };
      const series = body.status === 'success' ? (body.data?.result ?? []) : [];
      const down = series.filter((s) => s.value?.[1] !== '1' && !OPTIONAL_JOBS.includes(s.metric?.job ?? '')).map((s) => `${s.metric?.job ?? '?'} ${s.metric?.instance ?? '?'}`);
      return { ok: res.ok && series.length > 0 && down.length === 0, saw: `${series.length} targets, ${down.length} down${down.length ? `: ${down.join(', ').slice(0, 200)}` : ''}` };
    });
    for (const unit of UNITS) {
      await step(steps, `${unit} logs from the last ${LOG_MINUTES} minutes are in Loki`, async () => {
        const { lines } = await queryRange(loki, `{unit="${unit}"}`, LOG_MINUTES, 5);
        return { ok: lines.length > 0, saw: `${lines.length} lines read` };
      });
    }
    return steps;
  };
}

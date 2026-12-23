/**
 * query_metrics: read-only access to Prometheus on metrics-240, from a short allowlist (PET-991).
 *
 * ⚠ THE CALLER NEVER WRITES PromQL. `name` picks one fixed query from QUERIES. The only caller input
 * that reaches the query is `instance`, which is matched as an exact label value after a strict
 * character check. At most METRICS_MAX_SERIES series return.
 *
 * ⚠ AN EMPTY RESULT IS NOT PROOF. `source` says which query ran and how many series came back. A failed
 * read throws. A result with no series for a query that should have some is returned with that count,
 * never as "all fine".
 */
import { z } from 'zod';
import { fetchWithTimeout, LabToolError, type LabTool } from './types.js';

export const METRICS_MAX_SERIES = 60;

export interface PrometheusConfig {
  /** Such as http://192.168.50.240:9090 */
  baseUrl: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** The only queries the tool runs. `{{sel}}` is replaced with an instance matcher or nothing. */
export const QUERIES = {
  service_probes: { help: 'blackbox probe result per service endpoint: 1 up, 0 down', promql: 'probe_success{{sel}}', label: 'instance' },
  probes_down: { help: 'service endpoints whose probe is failing now', promql: 'probe_success{{sel}} == 0', label: 'instance' },
  targets_up: { help: 'scrape targets: 1 up, 0 down', promql: 'up{{sel}}', label: 'instance' },
  cpu_busy_percent: { help: 'CPU busy percent over 5 minutes per host', promql: '100 - avg by (instance) (rate(node_cpu_seconds_total{mode="idle"{{and}}}[5m])) * 100', label: 'instance' },
  memory_available_percent: { help: 'memory available percent per host', promql: '100 * node_memory_MemAvailable_bytes{{sel}} / node_memory_MemTotal_bytes{{sel}}', label: 'instance' },
  root_disk_used_percent: { help: 'root filesystem used percent per host', promql: '100 * (1 - node_filesystem_avail_bytes{mountpoint="/"{{and}}} / node_filesystem_size_bytes{mountpoint="/"{{and}}})', label: 'instance' },
  gpu_memory_used_percent: { help: 'GPU memory in use percent per card', promql: '100 * nvidia_smi_memory_used_bytes{{sel}} / nvidia_smi_memory_total_bytes{{sel}}', label: 'instance', keep: ['uuid', 'name'] },
  gpu_temperature_celsius: { help: 'GPU temperature per card', promql: 'nvidia_smi_temperature_gpu{{sel}}', label: 'instance', keep: ['uuid', 'name'] },
  thalamus_lane_up: { help: 'Thalamus Ollama lanes: 1 up, 0 down', promql: 'thalamus_lane_up{{sel}}', label: 'instance', keep: ['lane', 'model'] },
  thalamus_calls_last_hour: { help: 'Thalamus model calls in the last hour by caller, lane and result; the first call of a series after a gateway restart is not counted', promql: 'sum by (instance, caller, lane, result) (increase(thalamus_calls_total{{sel}}[1h])) > 0', label: 'instance', keep: ['caller', 'lane', 'result'] },
} as const;

type Name = keyof typeof QUERIES;
const INSTANCE = /^[A-Za-z0-9._:-]{1,80}$/;

export function buildPromql(name: Name, instance?: string): string {
  const q = QUERIES[name].promql;
  const sel = instance ? `{instance=~"${instance.replace(/[.]/g, '\\\\.')}(:[0-9]+)?"}` : '';
  const and = instance ? `, instance=~"${instance.replace(/[.]/g, '\\\\.')}(:[0-9]+)?"` : '';
  return q.replaceAll('{{sel}}', sel).replaceAll('{{and}}', and);
}

export function queryMetricsTool(cfg: PrometheusConfig): LabTool {
  const names = Object.keys(QUERIES) as [Name, ...Name[]];
  const input = z.strictObject({
    name: z.enum(names).describe(names.map((n) => `${n}: ${QUERIES[n].help}`).join('; ')),
    instance: z.string().regex(INSTANCE, 'a host or address such as 192.168.50.240').optional().describe('Only this instance, such as 192.168.50.240 (any port)'),
  });
  return {
    name: 'query_metrics',
    description:
      'Read one named Prometheus query from metrics-240: probe results, scrape targets, CPU, memory and root disk per host, GPU memory and temperature per card, and Thalamus lanes and calls. ' +
      `At most ${METRICS_MAX_SERIES} series return. Read \`source\` for the query that ran and how many series it returned; a failed read is an error.`,
    input,
    async run(i: z.infer<typeof input>) {
      const promql = buildPromql(i.name, i.instance);
      const url = new URL('/api/v1/query', cfg.baseUrl);
      url.searchParams.set('query', promql);
      const res = await fetchWithTimeout(cfg.fetch ?? fetch, url.toString(), { method: 'GET', redirect: 'error' }, cfg.timeoutMs ?? 15_000, 'Prometheus');
      if (!res.ok) throw new LabToolError(`Prometheus answered HTTP ${res.status}`);
      let body: { status?: string; data?: { result?: { metric?: Record<string, string>; value?: [number, string] }[] } };
      try {
        body = (await res.json()) as typeof body;
      } catch {
        throw new LabToolError('Prometheus answered with a body that is not JSON');
      }
      if (body.status !== 'success' || !Array.isArray(body.data?.result)) throw new LabToolError('Prometheus answered without a success result');
      const series = body.data.result.map((r) => {
        const v = Number(r.value?.[1]);
        if (!Number.isFinite(v)) throw new LabToolError('Prometheus returned a value that is not a number');
        const q = QUERIES[i.name];
        const extra = Object.fromEntries(('keep' in q ? q.keep : []).flatMap((k) => (r.metric?.[k] ? [[k, r.metric[k]]] : [])));
        return { instance: r.metric?.instance ?? '?', job: r.metric?.job, ...extra, value: Math.round(v * 100) / 100 };
      });
      return {
        source: `Prometheus instant query ${i.name}: ${series.length} series${series.length > METRICS_MAX_SERIES ? `, ${METRICS_MAX_SERIES} shown` : ''}; ${promql}`,
        data: { series: series.slice(0, METRICS_MAX_SERIES) },
      };
    },
  };
}

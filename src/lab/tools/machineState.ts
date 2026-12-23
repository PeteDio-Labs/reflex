/**
 * get_machine_state: the reads of Vault 223, runner 233 and claude 247 that need no login (PET-1144).
 *
 * ⚠ NO NEW CREDENTIAL AND NO SHELL. Vault's `sys/health` is unauthenticated, and the rest comes from Prometheus,
 * which already scrapes these hosts. Journal lines are query_logs' job.
 */
import { z } from 'zod';
import { fetchWithTimeout, LabToolError, type LabTool } from './types.js';

const MACHINES = { '223': '192.168.50.223', '233': '192.168.50.233', '247': '192.168.50.247' } as const;

export interface MachineStateConfig {
  vault: { addr: string; caPem: string };
  prometheus: { baseUrl: string };
  fetch?: typeof fetch;
}

export function machineStateTool(cfg: MachineStateConfig): LabTool {
  const input = z.strictObject({ vmid: z.enum(['223', '233', '247']).describe('223 Vault, 233 the runner, 247 claude') });
  const f = () => cfg.fetch ?? fetch;

  async function series(promql: string): Promise<{ metric: Record<string, string>; value: number }[]> {
    const url = new URL('/api/v1/query', cfg.prometheus.baseUrl);
    url.searchParams.set('query', promql);
    const res = await fetchWithTimeout(f(), url.toString(), { redirect: 'error' }, 15_000, 'Prometheus');
    if (!res.ok) throw new LabToolError(`Prometheus answered HTTP ${res.status}`);
    const body = (await res.json()) as { status?: string; data?: { result?: { metric?: Record<string, string>; value?: [number, string] }[] } };
    if (body.status !== 'success' || !Array.isArray(body.data?.result)) throw new LabToolError('Prometheus answered without a success result');
    return body.data.result.map((r) => ({ metric: r.metric ?? {}, value: Number(r.value?.[1]) }));
  }

  async function vaultHealth(): Promise<Record<string, unknown>> {
    // standbyok and the code overrides keep a sealed Vault a readable answer, not a bare 503.
    const url = `${cfg.vault.addr.replace(/\/$/, '')}/v1/sys/health?sealedcode=200&uninitcode=200&standbyok=true`;
    const res = await fetchWithTimeout(f(), url, { tls: { ca: cfg.vault.caPem }, redirect: 'error' } as RequestInit, 8_000, 'Vault health');
    if (!res.ok) throw new LabToolError(`Vault health answered HTTP ${res.status}`);
    const b = (await res.json()) as { sealed?: boolean; version?: string; initialized?: boolean };
    if (typeof b.sealed !== 'boolean') throw new LabToolError('Vault health answered with no sealed field');
    return { sealed: b.sealed, version: b.version, initialized: b.initialized };
  }

  return {
    name: 'get_machine_state',
    description: 'State of Vault 223, runner 233 or claude 247: scrape targets up or down, failed systemd units where collected, and for 223 the seal state and version.',
    input,
    async run({ vmid }: z.infer<typeof input>) {
      const host = MACHINES[vmid].replaceAll('.', '\\\\.');
      const at = `instance=~"${host}(:[0-9]+)?"`;
      const up = await series(`up{${at}}`);
      if (up.length === 0) throw new LabToolError(`Prometheus scrapes no target on ${MACHINES[vmid]}, so nothing was read`);
      // A host with no systemd collector has no series at all, which must not read as "no failed units".
      // A down node exporter has no unit series either, which is "unknown", not "not collected".
      const nodeDown = up.some((s) => s.metric.job === 'node' && s.value !== 1);
      const units = nodeDown ? [] : await series(`node_systemd_units{${at},state="failed"}`);
      const failed = units.length ? (await series(`node_systemd_unit_state{${at},state="failed"} == 1`)).map((s) => s.metric.name ?? '?') : null;
      return {
        source: `Prometheus: ${up.length} scrape target(s) on ${MACHINES[vmid]}${vmid === '223' ? '; Vault sys/health' : ''}`,
        data: {
          targets: up.map((s) => ({ job: s.metric.job, up: s.value === 1 })),
          failedUnits: failed ?? (nodeDown ? 'unknown: the node exporter is down' : 'not collected on this host'),
          ...(vmid === '223' ? { vault: await vaultHealth() } : {}),
        },
      };
    },
  };
}

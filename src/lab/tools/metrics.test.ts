import { describe, expect, it, mock } from 'bun:test';
import { buildPromql, queryMetricsTool } from './metrics.js';

const reply = (result: unknown[], status = 200) => new Response(JSON.stringify({ status: 'success', data: { result } }), { status });
const cfg = (f: unknown) => ({ baseUrl: 'http://prom:9090', fetch: f as typeof fetch });

describe('query_metrics', () => {
  it('runs a fixed query and returns the series with what was examined', async () => {
    const f = mock(async () => reply([{ metric: { instance: 'a:9100', job: 'node' }, value: [1, '0'] }, { metric: { instance: 'b' }, value: [1, '1'] }]));
    const t = queryMetricsTool(cfg(f));
    const res = (await t.run(t.input.parse({ name: 'service_probes' }))) as { source: string; data: { series: unknown[] } };
    expect(new URL(String((f.mock.calls[0] as unknown as [string])[0])).searchParams.get('query')).toBe('probe_success');
    expect(res.source).toContain('2 series');
    expect(res.data.series).toHaveLength(2);
  });
  it('keeps only the listed labels for the GPU and Thalamus queries', async () => {
    const f = mock(async () => reply([{ metric: { instance: 'h:9091', job: 'thalamus', caller: 'recall', lane: '1660s', result: 'ok', secret: 'x' }, value: [1, '3'] }]));
    const t = queryMetricsTool(cfg(f));
    const res = (await t.run(t.input.parse({ name: 'thalamus_calls_last_hour' }))) as { data: { series: unknown[] } };
    expect(res.data.series).toEqual([{ instance: 'h:9091', job: 'thalamus', caller: 'recall', lane: '1660s', result: 'ok', value: 3 }]);
    expect(buildPromql('thalamus_calls_last_hour', 'h')).toContain('increase(thalamus_calls_total{instance=~"h(:[0-9]+)?"}[1h])');
  });
  it('scopes to one instance with an escaped matcher', () => {
    expect(buildPromql('targets_up', '192.168.50.240')).toBe('up{instance=~"192\\\\.168\\\\.50\\\\.240(:[0-9]+)?"}');
    expect(buildPromql('cpu_busy_percent', 'h1')).toContain('{mode="idle", instance=~"h1(:[0-9]+)?"}');
  });
  it('refuses free-form PromQL, unknown names and extra keys', () => {
    const t = queryMetricsTool(cfg(mock(async () => reply([]))));
    for (const bad of [{ name: 'up' }, { name: 'targets_up', instance: 'a"}' }, { name: 'targets_up', instance: 'x y' }, { name: 'targets_up', query: 'up' }, {}]) expect(() => t.input.parse(bad)).toThrow();
  });
  it('throws on a failed or malformed read instead of returning nothing', async () => {
    const t = queryMetricsTool(cfg(mock(async () => reply([], 503))));
    await expect(t.run(t.input.parse({ name: 'targets_up' }))).rejects.toThrow(/HTTP 503/);
    const t2 = queryMetricsTool(cfg(mock(async () => reply([{ metric: {}, value: [1, 'NaN'] }]))));
    await expect(t2.run(t2.input.parse({ name: 'targets_up' }))).rejects.toThrow(/not a number/);
  });
});

import { describe, expect, it } from 'bun:test';
import { machineStateTool } from './machineState.js';
import { repoVariablesTool } from './repoVariables.js';

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
const prom = (result: unknown[]) => json({ status: 'success', data: { result } });

describe('get_machine_state', () => {
  const tool = (up: unknown[]) =>
    machineStateTool({
      vault: { addr: 'https://v:8200', caPem: 'x' },
      prometheus: { baseUrl: 'http://p:9090' },
      fetch: (async (u: string) => (u.includes('sys/health') ? json({ sealed: false, version: '1.2.3' }) : u.includes('query=up') ? prom(up) : prom([]))) as unknown as typeof fetch,
    });

  it('reports the seal state, and says when units are not collected', async () => {
    const out = await tool([{ metric: { job: 'node' }, value: [0, '1'] }]).run({ vmid: '223' });
    expect(out.data).toMatchObject({ failedUnits: 'not collected on this host', vault: { sealed: false, version: '1.2.3' } });
  });

  it('fails when nothing scrapes the host', async () => {
    await expect(tool([]).run({ vmid: '233' })).rejects.toThrow('nothing was read');
  });
});

describe('list_repo_variables', () => {
  it('fails loudly when the App may not read variables', async () => {
    const t = repoVariablesTool({ appId: '1', installationId: '2', privateKeyPem: 'bad', fetchImpl: (async () => json({}, 422)) as unknown as typeof fetch });
    await expect(t.run({ repo: 'petedio-iac' })).rejects.toThrow('Variables: read');
  });
});

import { generateKeyPairSync } from 'node:crypto';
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
  const privateKeyPem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const tool = (mint: Response, vars?: Response) => {
    const seen: string[] = [];
    const fetchImpl = (async (u: string) => {
      seen.push(u);
      return u.includes('access_tokens') ? mint : vars!;
    }) as unknown as typeof fetch;
    return { seen, t: repoVariablesTool({ appId: '1', installationId: '2', privateKeyPem, fetchImpl }) };
  };
  const token = () => json({ token: 't', expires_at: '2099-01-01T00:00:00Z' });

  it('says the permission may be missing when GitHub refuses the mint', async () => {
    const { t, seen } = tool(json({}, 422));
    await expect(t.run({ repo: 'petedio-iac' })).rejects.toThrow('Variables: read');
    expect(seen).toHaveLength(1);
  });

  it('never returns the value of an unlisted variable', async () => {
    const { t } = tool(token(), json({ total_count: 2, variables: [{ name: 'ALLOW_DESTROY', value: 'false' }, { name: 'OTHER', value: 'hidden-value' }] }));
    const out = await t.run({ repo: 'petedio-iac' });
    expect(out.data).toMatchObject({ shown: [{ name: 'ALLOW_DESTROY', value: 'false' }], other: ['OTHER'] });
    expect(JSON.stringify(out)).not.toContain('hidden-value');
  });

  it('fails on a partial page', async () => {
    const { t } = tool(token(), json({ total_count: 40, variables: [] }));
    await expect(t.run({ repo: 'petedio-iac' })).rejects.toThrow('only 0 were read');
  });
});

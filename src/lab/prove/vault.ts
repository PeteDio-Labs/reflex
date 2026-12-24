/** Vault: unsealed, and a service token can still read what it is allowed to (names only). */
import { fetchWithTimeout } from '../tools/types.js';
import type { VaultConfig, VaultMetadataClient } from '../tools/vault.js';
import { step, type Check, type Step } from './types.js';

export function vaultCheck(cfg: VaultConfig, client: Pick<VaultMetadataClient, 'list'>): Check {
  return async () => {
    const steps: Step[] = [];
    await step(steps, 'Vault is unsealed', async () => {
      const res = await fetchWithTimeout(cfg.fetch ?? fetch, `${cfg.addr.replace(/\/$/, '')}/v1/sys/health`, { tls: { ca: cfg.caPem } } as RequestInit, 8_000, 'Vault sys/health');
      const b = (await res.json()) as { sealed?: boolean; initialized?: boolean; version?: string };
      return { ok: res.ok && b.sealed === false && b.initialized === true, saw: `HTTP ${res.status}, sealed ${b.sealed}, version ${b.version ?? 'unknown'}` };
    });
    await step(steps, 'a service token can read the secret list', async () => {
      const names = await client.list();
      return { ok: names.length > 0, saw: `${names.length} names listed, no value read` };
    });
    return steps;
  };
}

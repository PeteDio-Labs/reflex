/**
 * Recall: the index is fresh, and known questions return the note that answers them in the top five.
 * The questions come from petedio-search `eval/questions.jsonl`. All four hit on the live index on 2026-12-24,
 * so a miss is a change in Recall or in the note, and either is worth reading.
 */
import { fetchWithTimeout } from '../tools/types.js';
import type { SearchConfig } from '../tools/search.js';
import { step, type Check, type Step } from './types.js';

export const QUESTIONS: ReadonlyArray<{ q: string; expect: readonly string[] }> = [
  { q: 'Which SSH key gets me onto the Proxmox host, and which one into the containers?', expect: ['Practices/ssh-keys-two-hops.md'] },
  { q: 'How do I unseal Vault after it seals?', expect: ['Systems/vault-and-secrets.md', 'Hosts/223-vault.md', 'petedio-iac/docs/runbooks/vault-bootstrap.md'] },
  { q: 'How do the TVs reach Plex over the mesh network?', expect: ['Systems/plex-on-the-mesh.md'] },
  { q: 'Why does a full downloads volume deadlock instead of draining?', expect: ['Practices/downloads-and-torrents.md'] },
];

export function recallCheck(cfg: SearchConfig | null): Check {
  return async () => {
    if (!cfg) return { notRun: 'LAB_SEARCH_TOKEN is not set' };
    const f = cfg.fetch ?? fetch;
    const steps: Step[] = [];
    await step(steps, 'the index is fresh', async () => {
      const res = await fetchWithTimeout(f, new URL('/freshz', cfg.baseUrl).toString(), { redirect: 'error' }, 5_000, 'Recall /freshz');
      const body = (await res.json()) as { index?: { age_minutes?: number | null } };
      return { ok: res.ok, saw: `HTTP ${res.status}, last refresh ${body.index?.age_minutes ?? 'never'} minutes ago` };
    });
    // Sessions ask for a rerank when Pulse's setting says so. A rerank that did not happen still answers, in the plain order, so it is counted.
    let reranked = 0;
    const missed: string[] = [];
    for (const { q, expect } of QUESTIONS) {
      await step(steps, q, async () => {
        const url = new URL('/api/search', cfg.baseUrl);
        url.searchParams.set('q', q);
        url.searchParams.set('k', '5');
        if (cfg.rerank) url.searchParams.set('rerank', '1');
        const res = await fetchWithTimeout(f, url.toString(), { headers: { authorization: `Bearer ${cfg.token}` }, redirect: 'error' }, 35_000, 'Recall search');
        if (!res.ok) return { ok: false, saw: `search answered HTTP ${res.status}` };
        const body = (await res.json()) as { hits?: Array<{ ref: string }>; rerank?: { ok?: boolean; reason?: string } };
        if (body.rerank?.ok) reranked++;
        else if (cfg.rerank) missed.push(body.rerank?.reason ?? 'no rerank in the answer');
        const refs = body.hits?.map((h) => h.ref) ?? [];
        const at = refs.findIndex((r) => expect.includes(r));
        return { ok: at >= 0, saw: at >= 0 ? `${refs[at]} at rank ${at + 1}` : `not in ${refs.length} hits; top was ${refs[0] ?? 'nothing'}` };
      });
    }
    if (cfg.rerank) {
      await step(steps, 'the reranker ordered every answer', async () => ({
        ok: reranked === QUESTIONS.length,
        saw: `${reranked} of ${QUESTIONS.length} reranked${missed.length ? `; ${[...new Set(missed)].join(', ').slice(0, 120)}` : ''}`,
      }));
    }
    return steps;
  };
}

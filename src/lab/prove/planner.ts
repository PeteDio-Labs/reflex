/**
 * The GPU planner: one fixed goal goes through Thalamus's POST /v1/proposals, the whole state machine, and comes
 * back with a ticket per ask. The route files nothing, so the check leaves nothing behind.
 *
 * It reads `not_run` until lab-agent has LAB_PROVE_PROPOSAL_TOKEN (petedio-iac seed-llm-proposal-token.sh, then
 * a deploy). A run holds two GPUs for over a minute, and nothing runs it unless a session asks.
 */
import { fetchWithTimeout } from '../tools/types.js';
import { step, type Check, type Step } from './types.js';

export const GOAL = 'Add a check that fails loudly when the nightly Recall refresh has not run for a day';

export interface PlannerCheckConfig {
  gatewayUrl: string;
  token: string;
  fetch?: typeof fetch;
}

interface Proposal {
  needs?: Array<{ met?: boolean }>;
  verdicts?: Array<{ passed?: boolean }>;
  items?: unknown[];
  sources?: unknown[];
  passed?: boolean;
}

export function plannerCheck(cfg: PlannerCheckConfig | null): Check {
  return async () => {
    if (!cfg) return { notRun: 'lab-agent has no proposal token: run petedio-iac scripts/seed-llm-proposal-token.sh, then deploy (PET-1321)' };
    const steps: Step[] = [];
    let body: Proposal = {};
    const ran = await step(steps, 'a full run answers', async () => {
      // The route stops a run at 280 s.
      const res = await fetchWithTimeout(cfg.fetch ?? fetch, `${cfg.gatewayUrl}/v1/proposals`, { method: 'POST', headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ goal: GOAL }), redirect: 'error' }, 300_000, 'proposal run');
      if (!res.ok) return { ok: false, saw: `HTTP ${res.status}` };
      body = (await res.json()) as Proposal;
      return { ok: true, saw: 'HTTP 200' };
    });
    if (!ran) return steps;
    await step(steps, 'it read sources and its claims held up', async () => {
      const passed = body.verdicts?.filter((v) => v.passed).length ?? 0;
      return { ok: (body.sources?.length ?? 0) > 0 && passed > 0, saw: `${body.sources?.length ?? 0} sources, ${passed} of ${body.verdicts?.length ?? 0} claims passed` };
    });
    await step(steps, 'every ask has a ticket', async () => {
      const met = body.needs?.filter((n) => n.met).length ?? 0;
      return { ok: body.passed === true && (body.items?.length ?? 0) > 0, saw: `${met} of ${body.needs?.length ?? 0} asks met, ${body.items?.length ?? 0} tickets kept` };
    });
    return steps;
  };
}

/**
 * Reflex: the bot and the merge desk are up, and a silent alert drill gets a hint and can be traced.
 *
 * The drill is Reflex's POST /v1/prove/alert: the same triager a real DOWN uses, with a fixed made-up monitor,
 * and no Discord message. So it proves the hint path and the request-ID trace (PET-1081). It does NOT prove that
 * Discord delivers a DM: it reads only that the bot is logged in.
 */
import { fetchWithTimeout } from '../tools/types.js';
import { queryRange, type LokiConfig } from '../tools/loki.js';
import { step, type Check, type Step } from './types.js';

export interface ReflexCheckDeps {
  /** Reflex's own origin on this host, such as http://127.0.0.1:3015. */
  baseUrl: string;
  askToken: string;
  loki: LokiConfig | null;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
}

interface Drill {
  requestId?: string;
  discordReady?: boolean;
  triage?: { configured?: boolean; answered?: boolean; by?: string; evidenceLines?: number };
}

interface Desk {
  state?: string;
  lastPollAt?: string | null;
  lastPollError?: string | null;
  lastPollPrs?: number;
  reposRead?: number;
  reposConfigured?: number;
}

const DESK_STALE_MS = 15 * 60_000;
/** Lines reach Loki a few seconds after they are written. */
const TRACE_TRIES = 8;
const TRACE_WAIT_MS = 4_000;

export function reflexCheck(deps: ReflexCheckDeps): Check {
  const f = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  return async () => {
    const steps: Step[] = [];
    await step(steps, 'the merge desk polled lately and read every repo', async () => {
      const res = await fetchWithTimeout(f, `${deps.baseUrl}/health`, { redirect: 'error' }, 5_000, 'Reflex /health');
      if (!res.ok) return { ok: false, saw: `HTTP ${res.status}` };
      const d = ((await res.json()) as { desk?: Desk }).desk ?? {};
      const age = d.lastPollAt ? now() - Date.parse(d.lastPollAt) : NaN;
      const ok = d.state === 'running' && age < DESK_STALE_MS && !d.lastPollError && (d.reposConfigured ?? 0) > 0 && d.reposRead === d.reposConfigured;
      return { ok, saw: `desk ${d.state ?? 'absent'}, polled ${Number.isFinite(age) ? `${Math.round(age / 60_000)} minutes ago` : 'never'}, ${d.reposRead ?? 0} of ${d.reposConfigured ?? 0} repos, ${d.lastPollPrs ?? 0} PRs${d.lastPollError ? ', last poll had an error' : ''}` };
    });

    let drill: Drill = {};
    await step(steps, 'a drill alert gets a hint, and the bot is logged in to Discord', async () => {
      const res = await fetchWithTimeout(f, `${deps.baseUrl}/v1/prove/alert`, { method: 'POST', headers: { authorization: `Bearer ${deps.askToken}` }, redirect: 'error' }, 45_000, 'Reflex drill');
      if (!res.ok) return { ok: false, saw: `the drill answered HTTP ${res.status}` };
      drill = (await res.json()) as Drill;
      const t = drill.triage ?? {};
      return {
        // `reads` is Pulse's code template, which answers when the model cannot. That is not a working hint path.
        ok: drill.discordReady === true && t.answered === true && t.by !== 'reads',
        saw: `Discord ${drill.discordReady ? 'logged in' : 'not logged in'}; triage ${t.configured ? (t.answered ? `answered (${t.by ?? 'local'})` : 'gave no hint') : 'is off'}`,
      };
    });

    await step(steps, "the hint came from Pulse's lab reads", async () => {
      const n = drill.triage?.evidenceLines ?? 0;
      return { ok: n > 0, saw: `${n} lab reads behind the hint` };
    });

    await step(steps, 'one request ID links Reflex, Pulse and Thalamus', async () => {
      if (!deps.loki) return { ok: false, saw: 'LAB_LOKI_URL is not set, so nothing was traced' };
      if (!drill.requestId || !/^[A-Za-z0-9._-]{8,64}$/.test(drill.requestId)) return { ok: false, saw: 'the drill returned no usable request ID' };
      const want = ['pete-bot.service', 'lab-agent.service', 'llm-gateway.service'];
      let units: string[] = [];
      let lines = 0;
      for (let i = 0; i < TRACE_TRIES; i++) {
        const r = await queryRange(deps.loki, `{job=~".+"} |= "${drill.requestId}"`, 10, 100);
        lines = r.lines.length;
        units = [...new Set(r.lines.map((l) => l.unit ?? '?'))];
        if (want.every((u) => units.includes(u))) break;
        if (i < TRACE_TRIES - 1) await sleep(TRACE_WAIT_MS);
      }
      const missing = want.filter((u) => !units.includes(u));
      return { ok: missing.length === 0, saw: `request ${drill.requestId}: ${lines} lines from ${units.join(', ') || 'no unit'}${missing.length ? `; missing ${missing.join(', ')}` : ''}` };
    });
    return steps;
  };
}

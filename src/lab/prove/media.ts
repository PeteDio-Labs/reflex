/**
 * Media: tracerr's own stack verdict passes, and both Plex servers answer with their libraries.
 * ⚠ The Plex read names who is watching what. Only counts leave this file.
 */
import { fetchWithTimeout } from '../tools/types.js';
import type { TracerrConfig } from '../tools/tracerr.js';
import { step, type Check, type Step } from './types.js';

export const PLEX_SERVERS = 2;

export function mediaCheck(cfg: TracerrConfig | null): Check {
  return async () => {
    if (!cfg) return { notRun: 'LAB_MTRACE_TOKEN is not set' };
    const f = cfg.fetch ?? fetch;
    const steps: Step[] = [];
    await step(steps, 'nothing in the media stack would silently miss a request', async () => {
      const res = await fetchWithTimeout(f, `${cfg.baseUrl}/health/stack`, { redirect: 'error' }, 30_000, 'tracerr /health/stack');
      const b = (await res.json()) as { ok?: boolean; examined?: string[]; problems?: string[] };
      const examined = b.examined?.length ?? 0;
      return { ok: res.ok && b.ok === true && examined > 0, saw: `HTTP ${res.status}, ${examined} things examined${b.problems?.length ? `; ${b.problems.join('; ').slice(0, 160)}` : ''}` };
    });
    await step(steps, 'both Plex servers answer with the film and TV libraries', async () => {
      const res = await fetchWithTimeout(f, `${cfg.baseUrl}/api/tool/get_now_playing`, { method: 'POST', headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' }, body: '{}', redirect: 'error' }, 30_000, 'tracerr get_now_playing');
      if (!res.ok) return { ok: false, saw: `tracerr answered HTTP ${res.status}` };
      const text = ((await res.json()) as { result?: { text?: string } }).result?.text ?? '';
      const films = text.match(/^\s*Movies \(movie\)/gm)?.length ?? 0;
      const tv = text.match(/^\s*TV Shows \(show\)/gm)?.length ?? 0;
      return { ok: films >= PLEX_SERVERS && tv >= PLEX_SERVERS, saw: `films on ${films} of ${PLEX_SERVERS} servers, TV on ${tv} of ${PLEX_SERVERS}` };
    });
    return steps;
  };
}

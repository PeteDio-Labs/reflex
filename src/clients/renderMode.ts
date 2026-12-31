/** Turns Thalamus render mode on or off (PET-1383) and says what the gateway did. */
import type { GatewaySettings } from './llmGateway.js';

export async function setRenderMode(g: GatewaySettings | null, on: boolean, fetchImpl: typeof fetch = fetch): Promise<string> {
  if (!g) return '❌ The model gateway is not configured on this host, so nothing changed.';
  let res: Response;
  try {
    res = await fetchImpl(`${g.url}/v1/mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${g.token}` },
      body: JSON.stringify({ mode: on ? 'render' : 'auto' }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    return '❌ The model gateway did not answer, so render mode may not have changed.';
  }
  if (!res.ok) return `❌ The model gateway answered HTTP ${res.status}, so nothing changed.`;
  const body = (await res.json().catch(() => ({}))) as { renderAllUntil?: unknown; renderSpareRefused?: unknown; renderHolds?: unknown; lanes?: unknown };
  if (!on) {
    // A normal render never holds every card, so all of them held means the gateway has not let the mode go.
    const pending = Array.isArray(body.renderHolds) && Array.isArray(body.lanes) && body.lanes.length > 0 && body.renderHolds.length === body.lanes.length;
    return pending ? 'Render mode is ending. Qwen jobs run again once the render lets go of the cards, at most about two minutes from now.' : 'Render mode is off. Qwen jobs run again.';
  }
  if (typeof body.renderAllUntil !== 'string') return '❌ The gateway did not report render mode on. It may need the newer version deployed.';
  const cards = body.renderSpareRefused === true ? 'The render relay refused the spare GPU, so it sits out.' : 'Every GPU renders.';
  return `Render mode is on. ${cards} Alerts go to Haiku, and other Qwen jobs wait. It ends by itself when the render stops.`;
}

export interface RenderView {
  renderMode: boolean;
  renderAllUntil: string | null;
  cards: string[];
  relay: 'ok' | 'old' | 'unreachable' | 'none';
  job: { id: string; done: number; total: number; secondsLeft?: number } | null;
  queue: { waiting: number; running: number } | null;
}

/** GET /v1/render on the gateway (PET-1389): the one source `/render status` and the lab MCP's render_status read. */
export async function readRender(g: GatewaySettings, fetchImpl: typeof fetch = fetch): Promise<RenderView> {
  let res: Response;
  try {
    res = await fetchImpl(`${g.url}/v1/render`, { headers: { authorization: `Bearer ${g.token}` }, redirect: 'error', signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new Error('the model gateway did not answer');
  }
  if (!res.ok) throw new Error(`the model gateway answered HTTP ${res.status}`);
  const body = (await res.json().catch(() => null)) as RenderView | null;
  if (!body || !Array.isArray(body.cards)) throw new Error('the model gateway sent no render status');
  return body;
}

/** The status as `/render status` says it. Discord shows `<t:…:t>` in the reader's own time zone. */
export async function renderStatus(g: GatewaySettings | null, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<string> {
  if (!g) return '❌ The model gateway is not configured on this host.';
  let v: RenderView;
  try {
    v = await readRender(g, fetchImpl);
  } catch (err) {
    return `❌ No render status: ${(err as Error).message}.`;
  }
  const at = (ms: number) => `<t:${Math.round(ms / 1000)}:t>`;
  const lines: string[] = [];
  const j = v.job;
  if (v.relay === 'unreachable') lines.push('The render relay did not answer, so the job is unknown.');
  else if (v.relay !== 'ok') lines.push('The render relay does not report its job, so the job is unknown.');
  else if (!j) lines.push('No job is on the relay.');
  else if (j.done >= j.total) lines.push(`**${j.id}**: all ${j.total} frames are rendered.`);
  else lines.push(`**${j.id}**: ${j.done} of ${j.total} frames${j.secondsLeft === undefined ? '' : `, done about ${at(now + j.secondsLeft * 1000)}`}.`);
  lines.push(v.cards.length ? `GPUs held for rendering: ${v.cards.join(', ')}.` : 'No GPU is held for rendering.');
  lines.push(v.renderAllUntil ? `Render mode is on until ${at(Date.parse(v.renderAllUntil))}.` : 'Render mode is off.');
  if (v.queue) lines.push(`Qwen jobs: ${v.queue.waiting} waiting, ${v.queue.running} running.`);
  return lines.join('\n');
}

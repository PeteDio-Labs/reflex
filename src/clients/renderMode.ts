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

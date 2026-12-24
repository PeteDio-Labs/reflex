/**
 * The Synapse poster (CHG-0014, PET-1004): the hub's second Poster, for a message from Claude.
 *
 * Synapse is its own Discord app, so a DM from Claude reads as Synapse and not as Reflex. It sends
 * with REST. A press on a button goes to the app that sent the card, so `synapseGateway.ts` holds
 * Synapse's own gateway connection for those, in the same process. It opens the DM channel with the owner
 * once, then posts to it. The channel id is kept for the life of the process.
 *
 * ⚠ THE TOKEN NEVER LEAVES THIS FILE. It is not logged, not put in an error and not returned. An
 * error carries Discord's HTTP status and its numeric error code, and nothing from the request.
 * A timeout after Discord accepted a send reads as a failure, and the hub then falls back, so a rare duplicate
 * is possible. That costs less than a lost page.
 *
 * Discord lets a bot DM only a user it shares a server with or who installed the app, so a 403
 * with code 50007 reads "cannot send messages to this user" and means the install is missing.
 */
import { hubCustomId, type PostOptions, type Poster } from './hub.js';

const API = 'https://discord.com/api/v10';

export class SynapseError extends Error {
  constructor(readonly status: number, readonly code: number | null, step: string) {
    super(`Synapse ${step} answered HTTP ${status}${code === null ? '' : `, Discord code ${code}`}`);
  }
}

/** Discord's component JSON: one row of quick-action buttons, then one row of link buttons. */
function componentRows(opts: PostOptions = {}): unknown[] {
  const rows: unknown[] = [];
  const { actions = [], taps = [], alertId } = opts;
  if (actions.length && alertId) rows.push({ type: 1, components: actions.map((a) => ({ type: 2, style: 2, label: a.label, custom_id: hubCustomId(alertId, a.id) })) });
  if (taps.length) rows.push({ type: 1, components: taps.map((t) => ({ type: 2, style: 5, label: t.label, url: t.url })) });
  return rows;
}

/** `takesActions` says whether Synapse's gateway is connected, so a card is never sent whose press nothing would answer. */
export function synapsePoster(token: string, ownerUserId: string, fetchImpl: typeof fetch = fetch, takesActions: () => boolean = () => false): Poster {
  let channelId = '';
  async function call(step: string, path: string, body: unknown): Promise<{ id?: string }> {
    const res = await fetchImpl(`${API}${path}`, {
      method: 'POST',
      headers: { authorization: `Bot ${token}`, 'content-type': 'application/json', 'user-agent': 'DiscordBot (synapse, 1)' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      let code: number | null = null;
      try {
        const j = (await res.json()) as { code?: unknown };
        if (typeof j.code === 'number') code = j.code;
      } catch {
        // No JSON body: the status alone says it.
      }
      throw new SynapseError(res.status, code, step);
    }
    return (await res.json()) as { id?: string };
  }
  return {
    takesActions,
    async post(text, opts) {
      if (!channelId) {
        const ch = await call('open DM', '/users/@me/channels', { recipient_id: ownerUserId });
        if (!ch.id) throw new Error('Synapse open DM answered with no channel id');
        channelId = ch.id;
      }
      // A sender can type anything, so no mention in it may ping anyone. A refused send forgets the channel, so a
      // stale id (the DM was closed, or the install was removed) cannot pin every later page to the fallback.
      const components = componentRows(opts);
      const sent = await call('send', `/channels/${channelId}/messages`, { content: text, allowed_mentions: { parse: [] }, ...(components.length ? { components } : {}) }).catch((err) => {
        channelId = '';
        throw err;
      });
      if (!sent.id) throw new Error('Synapse send answered with no message id');
      return { messageId: sent.id };
    },
  };
}

/**
 * notify_pedro: a session's way to reach Pedro through the hub (Pedro, 2026-12-21).
 *
 * ⚠ THIS PINGS A PERSON. It posts to Reflex's /v1/post at severity `page`, so it lands in his
 * Discord DM (and any push bridge on it). Use it only when something needs him: a decision, a tap,
 * a failure he must act on. A status line belongs in the thread. A repeat with the same `key`
 * inside six hours is recorded and not sent again.
 *
 * It asks the hub to send through the Synapse bot, Claude's own Discord app; the hub falls back to Reflex's
 * bot when it cannot. The hub gives every post a reference such as AL-7K3F9. The tool returns it, and `get_alert` reads
 * it back. The bearer is Reflex's notify token, the same one the drift check already holds; it is
 * never returned, logged or put in an error. The message text is never logged.
 */
import { z } from 'zod';
import { redact } from '../../mcp-kit/index.js';
import { LabToolError, type LabTool } from './types.js';

const SENDER = 'Claude via lab MCP';

/** The hub's post URL from the notify URL the lab-agent is configured with. */
export function postUrlFrom(notifyUrl: string): string {
  if (!/\/v1\/notify\/?$/.test(notifyUrl)) throw new Error('LAB_NOTIFY_URL must end in /v1/notify so notify_pedro can find /v1/post');
  return notifyUrl.replace(/\/v1\/notify\/?$/, '/v1/post');
}

/** At most this many pings per hour from one lab-agent process, so a looping or injected caller cannot flood Pedro. */
export const MAX_PINGS_PER_HOUR = 6;

export function notifyPedroTool(notifyUrl: string, token: string, fetchImpl: typeof fetch = fetch, now: () => number = Date.now): LabTool {
  const url = postUrlFrom(notifyUrl);
  const sent: number[] = [];
  const input = z.object({
    message: z.string().trim().min(1).max(1500).describe('What Pedro must know or do, in a few short sentences. Never a secret.'),
    key: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe('Same key, same problem: a repeat inside six hours is recorded and not sent again. Leave it out for a one-off such as a test.'),
  });
  return {
    name: 'notify_pedro',
    readOnly: false,
    description:
      'Send Pedro one Discord DM through the Reflex hub, with a reference ID (AL-XXXXX) that get_alert reads back. ' +
      'It pings a person: use it only when something needs him (a decision, a tap, a failure he must act on), never for status. ' +
      'Pass `key` for a recurring problem so a repeat inside six hours is recorded and not sent again. Never put a secret in the message.',
    input,
    async run({ message: raw, key }: z.infer<typeof input>) {
      // Anything that looks like a secret is masked before it reaches Discord and the alert log.
      const message = redact(raw).text;
      const t = now();
      while (sent.length && t - sent[0]! > 3_600_000) sent.shift();
      if (sent.length >= MAX_PINGS_PER_HOUR) throw new LabToolError(`notify_pedro allows ${MAX_PINGS_PER_HOUR} pings an hour and that many went out; post the rest in the thread instead`);
      sent.push(t);
      let res: Response;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ from: SENDER, message, severity: 'page', bot: 'synapse', ...(key ? { key } : {}) }),
          signal: AbortSignal.timeout(15_000),
        });
      } catch (err) {
        throw new LabToolError(`no answer from the hub (${(err as Error).name}); it is unknown whether Pedro was reached, so check list_posts before you retry`);
      }
      if (res.status === 401) throw new LabToolError('the hub refused the lab-agent bearer (HTTP 401), so nothing was sent');
      let body: { id?: string; outcome?: string } = {};
      try {
        body = (await res.json()) as typeof body;
      } catch {
        // handled below
      }
      if (!res.ok) throw new LabToolError(`the hub answered HTTP ${res.status}${body.id ? ` (${body.id}, ${body.outcome ?? 'no outcome'})` : ''}, so Pedro was not reached`);
      if (!body.id || !body.outcome) throw new LabToolError('the hub answered with no reference ID or outcome, so the post is not confirmed');
      return {
        source: 'Reflex hub POST /v1/post',
        data: {
          id: body.id,
          outcome: body.outcome,
          reached: body.outcome === 'posted',
          note: body.outcome === 'repeat' ? 'the same key was posted in the last six hours, so Pedro was not pinged again' : undefined,
        },
      };
    },
  };
}

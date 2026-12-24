/**
 * notify_pedro: a session's way to reach Pedro through the hub (Pedro, 2026-12-21).
 *
 * ⚠ THIS PINGS A PERSON. It posts to Reflex's /v1/post at severity `page`, so it lands in his
 * Discord DM (and any push bridge on it). Use it only when something needs him: a decision, a tap,
 * a failure he must act on. A status line belongs in the thread. A repeat with the same `key`
 * inside six hours is recorded and not sent again. Without a `key` the tool derives one from the
 * message, so the same text sent twice reaches him once.
 *
 * Every call names the one thing Pedro does (`pedro_does`). A caller that cannot name it has
 * a status line, or a step that belongs to a host or another thread (Otto, Bella, the journal bus),
 * and the tool refuses it (CHG-0014: Discord only when it needs Pedro).
 *
 * It asks the hub to send through the Synapse bot, Claude's own Discord app; the hub falls back to Reflex's
 * bot when it cannot. The hub gives every post a reference such as AL-7K3F9. The tool returns it, and `get_alert` reads
 * it back. The bearer is Reflex's notify token, the same one the drift check already holds; it is
 * never returned, logged or put in an error. The message text is never logged.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { redact } from 'petedio-mcp-kit';
import { LabToolError, type LabTool } from './types.js';

const SENDER = 'Claude via lab MCP';

/** An answer that says nothing needs Pedro, or names a host or thread as the actor. The whole answer must match, so a real step that starts with "none of the runs passed" still goes through. */
const NOTHING = /^\W*(none|nothing|nothing needed|n\/a|na|no action|no action needed|no[- ]op|fyi|just fyi|status|status only|info|tbd|ok|okay|done)\W*$|^\W*(otto|bella|a thread|the thread|thread|claude)\b/i;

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
    pedro_does: z
      .string()
      .trim()
      .min(8)
      .max(200)
      .describe('The one thing Pedro does: "tap lab-write on run 123", "pick A or B", "reset the token in the Developer Portal". If the next step is Otto, Bella or another thread, do not call this tool; write it to the journal bus.'),
    key: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe('Same key, same problem: a repeat inside six hours is recorded and not sent again. Leave it out and the tool keys on the message text.'),
    actions: z
      .array(
        z.object({
          id: z.string().regex(/^[a-z0-9-]{1,24}$/).describe('Lowercase letters, digits and hyphens, up to 24 characters'),
          label: z.string().min(1).max(30).describe('The button text, up to 30 characters'),
        }),
      )
      .max(4)
      .optional()
      .describe('Up to four quick-action buttons for Pedro to tap. Read his tap with get_alert on the returned ID.'),
  });
  return {
    name: 'notify_pedro',
    readOnly: false,
    description:
      'Send Pedro one Discord DM through the Reflex hub, with a reference ID (AL-XXXXX) that get_alert reads back. ' +
      'It pings a person: use it only when something needs him (a decision, a tap, a failure he must act on), never for status. ' +
      'Name the one thing he does in `pedro_does`; a status line, or a step that belongs to Otto, Bella or a thread, is refused. A repeat of the same message, or of the same `key`, inside six hours is recorded and not sent again. Never put a secret in the message. ' +
      'Pass `actions` (up to four { id, label } buttons) to ask Pedro a question; to read which one he tapped, call get_alert with the returned ID: it shows the answer or `no answer yet`.',
    input,
    async run({ message: raw, pedro_does, key, actions: rawActions }: z.infer<typeof input>) {
      if (NOTHING.test(pedro_does)) throw new LabToolError('notify_pedro is for something Pedro does. Post a status line in the thread, or a host step on the journal bus, instead');
      // Anything that looks like a secret is masked before it reaches Discord and the alert log.
      const text = redact(raw).text;
      const action = redact(pedro_does).text;
      const message = `${text}\n-# You: ${action}`;
      const actions = rawActions?.map((a) => ({ id: a.id, label: redact(a.label).text.slice(0, 30) }));
      if (actions && new Set(actions.map((a) => a.id)).size !== actions.length) throw new LabToolError('the action ids must be unique, so nothing was sent');
      // Same text and same ask, same ping: the hub drops a repeated key for six hours. The key hashes the
      // masked text, so a secret in the message never reaches the alert log, even as a fingerprint.
      const norm = (v: string) => v.replace(/\s+/g, ' ').trim().toLowerCase();
      const postKey = key ?? createHash('sha256').update(`${norm(text)}\u0000${norm(action)}`).digest('hex').slice(0, 24);
      const t = now();
      while (sent.length && t - sent[0]! > 3_600_000) sent.shift();
      if (sent.length >= MAX_PINGS_PER_HOUR) throw new LabToolError(`notify_pedro allows ${MAX_PINGS_PER_HOUR} pings an hour and that many went out; post the rest in the thread instead`);
      sent.push(t);
      let res: Response;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          // Claude's cards and their buttons come from Synapse; the hub falls back to Reflex when it cannot.
          body: JSON.stringify({ from: SENDER, message, severity: 'page', key: postKey, bot: 'synapse', ...(actions && actions.length ? { actions } : {}) }),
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
      // A repeat reached no one, so it does not use up one of the hour's pings.
      if (body.outcome === 'repeat') sent.pop();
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

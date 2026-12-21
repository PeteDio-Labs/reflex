/**
 * notify_pedro: a session's way to reach Pedro through the hub (Pedro, 2026-12-21).
 *
 * ⚠ THIS PINGS A PERSON. It posts to Reflex's /v1/post at severity `page`, so it lands in his
 * Discord DM (and any push bridge on it). Use it only when something needs him: a decision, a tap,
 * a failure he must act on. A status line belongs in the thread. A repeat with the same `key`
 * inside six hours is recorded and not sent again.
 *
 * The hub gives every post a reference such as AL-7K3F9. The tool returns it, and `get_alert` reads
 * it back. The bearer is Reflex's notify token, the same one the drift check already holds; it is
 * never returned, logged or put in an error. The message text is never logged.
 */
import { z } from 'zod';
import { LabToolError, type LabTool } from './types.js';

const SENDER = 'Claude via lab MCP';

/** The hub's post URL from the notify URL the lab-agent is configured with. */
export function postUrlFrom(notifyUrl: string): string {
  return notifyUrl.replace(/\/v1\/notify\/?$/, '/v1/post');
}

export function notifyPedroTool(notifyUrl: string, token: string, fetchImpl: typeof fetch = fetch): LabTool {
  const url = postUrlFrom(notifyUrl);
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
    async run({ message, key }: z.infer<typeof input>) {
      let res: Response;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ from: SENDER, message, severity: 'page', ...(key ? { key } : {}) }),
          signal: AbortSignal.timeout(15_000),
        });
      } catch (err) {
        throw new LabToolError(`the hub could not be reached: ${(err as Error).name}`);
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

/**
 * POST /v1/post: the hub's front door (Pedro, 2026-12-11).
 *
 * Same bearer as /v1/notify. The sender names a severity; the hub decides whether the message
 * reaches Discord, gives the event an ID, and records it either way. See src/hub/hub.ts.
 * It is also the reports endpoint (PET-1087, PET-1092): a report names a severity and may carry up to five
 * `taps`, https link buttons under the DM. Only a page posts; every other report is recorded under its ID.
 * Response: { ok, id, outcome } where outcome is posted, repeat, recorded or failed (502).
 */
import type { Request, Response } from 'express';
import { z } from 'zod';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type Client, type DMChannel } from 'discord.js';
import { config } from '../../config.js';
import { logger } from '../../utils/index.js';
import { recordAlert, standaloneAlertId } from '../alertLog.js';
import { RepeatGate, SEVERITIES, hubCustomId, wantsDm, type Outcome, type Poster, type Severity } from '../../hub/hub.js';

const PostSchema = z.object({
  from: z.string().trim().min(1).max(100),
  message: z.string().trim().min(1).max(1800),
  // Missing means record only: a sender the policy has not met cannot ping anyone.
  // A typo is recorded under the name sent and treated as `log`, so it never posts and never vanishes.
  severity: z.string().trim().min(1).max(20).default('log'),
  /** Same key, same problem: a repeat inside six hours is recorded and not posted again. */
  key: z.string().trim().min(1).max(200).optional(),
  /** Which bot carries a page. `synapse` is Claude's own bot; the hub falls back to Reflex's when it cannot send. */
  bot: z.enum(['reflex', 'synapse']).default('reflex'),
  /** Up to five link buttons under the message (PET-1092): a report's "open the PR" or "open the run" taps. */
  taps: z
    .array(z.object({ label: z.string().trim().min(1).max(80), url: z.string().url().max(500).refine((u) => u.startsWith('https://'), 'https only') }).strict())
    .max(5)
    .optional(),
  /** Up to four quick-action buttons. Pedro's tap is recorded and `get_alert` reads it back. */
  actions: z
    .array(z.object({ id: z.string().regex(/^[a-z0-9-]{1,24}$/), label: z.string().min(1).max(30) }))
    .max(4)
    .refine((a) => new Set(a.map((x) => x.id)).size === a.length, { message: 'duplicate action id' })
    .optional(),
});

/** The bot this process runs, as the DM poster. */
export function discordPoster(client: Client, ownerUserId: string): Poster {
  return {
    async post(text, opts) {
      const user = await client.users.fetch(ownerUserId);
      const dm = (await user.createDM()) as DMChannel;
      // A sender can type anything, so no mention in it may ping anyone.
      const taps = opts?.taps ?? [];
      const actions = opts?.actions ?? [];
      const rows: ActionRowBuilder<ButtonBuilder>[] = [];
      if (actions.length > 0 && opts?.alertId) {
        const alertId = opts.alertId;
        rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(actions.map((a) => new ButtonBuilder().setCustomId(hubCustomId(alertId, a.id)).setLabel(a.label).setStyle(ButtonStyle.Secondary))));
      }
      if (taps.length) rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(taps.map((t) => new ButtonBuilder().setLabel(t.label).setStyle(ButtonStyle.Link).setURL(t.url))));
      const components = rows;
      const sent = await dm.send({ content: text, allowedMentions: { parse: [] }, ...(components.length ? { components } : {}) });
      return { messageId: sent.id };
    },
  };
}

export function createPostHandler(poster: Poster, gate: RepeatGate = new RepeatGate(), synapse: Poster | null = null) {
  return async function postHandler(req: Request, res: Response): Promise<void> {
    const expected = config.httpServer.notifyToken;
    const got = (req.header('authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!expected || got.length !== expected.length || got !== expected) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    const parsed = PostSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'bad payload', detail: parsed.error.issues.slice(0, 3) });
      return;
    }
    const { from, message, key, taps, actions } = parsed.data;
    const sent = parsed.data.severity;
    const severity: Severity = (SEVERITIES as readonly string[]).includes(sent) ? (sent as Severity) : 'log';
    const gateKey = key ? JSON.stringify([from, key]) : '';
    const id = standaloneAlertId(from);
    let via = 'reflex';
    const record = (outcome: Outcome): void => void recordAlert('hub', id, [from], message, { severity: sent, outcome, via });

    if (!wantsDm(severity)) {
      record('recorded');
      res.json({ ok: true, id, outcome: 'recorded' satisfies Outcome });
      return;
    }
    if (key && gate.repeats(gateKey)) {
      record('repeat');
      res.json({ ok: true, id, outcome: 'repeat' satisfies Outcome });
      return;
    }
    try {
      const text = `**${from}**\n${message}\n-# ref ${id}`;
      let sent: { messageId: string } | null = null;
      const opts = taps?.length || actions?.length ? { ...(taps?.length ? { taps } : {}), ...(actions?.length ? { actions, alertId: id } : {}) } : undefined;
      const post = (p: Poster) => (opts ? p.post(text, opts) : p.post(text));
      // A press goes to the app that sent the card. Quick actions go to Synapse only while it can receive them.
      if (parsed.data.bot === 'synapse' && synapse && (!actions?.length || synapse.takesActions?.())) {
        try {
          sent = await post(synapse);
          via = 'synapse';
        } catch (err) {
          // Never lose a ping: Reflex's own bot carries it, and the log says why Synapse did not.
          logger.warn(`/v1/post: Synapse could not send (${err instanceof Error ? err.message : 'unknown'}), falling back to Reflex (${id})`);
        }
      }
      sent ??= await post(poster);
      record('posted');
      logger.info(`/v1/post posted from ${from} as ${sent.messageId} via ${via} (${id})`);
      res.json({ ok: true, id, outcome: 'posted' satisfies Outcome, messageId: sent.messageId, via });
    } catch (err) {
      if (key) gate.forget(gateKey);
      record('failed');
      const detail = err instanceof Error ? err.message : String(err);
      logger.error(`/v1/post could not post: ${detail}`);
      res.status(502).json({ error: 'delivery failed', id, outcome: 'failed' satisfies Outcome, detail: detail.slice(0, 300) });
    }
  };
}

export default createPostHandler;

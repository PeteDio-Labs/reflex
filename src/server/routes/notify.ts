/**
 * POST /v1/notify — put one free-text message in the owner's DM (PET-579).
 *
 * WHY THIS EXISTS. /v1/alert is the only other way in, and it takes an Uptime Kuma
 * webhook. A session that wants Pedro's attention would have to pose as a monitor: its
 * message would arrive as a red DOWN embed and add incident state that never recovers.
 * This route sends the text and records nothing.
 *
 * WHY ITS OWN TOKEN (PET-584). This route is the first way every session reaches Pedro,
 * so its token sits on claude-247 and codex-248, readable by their session users. Those
 * sessions must not be able to post a fake DOWN alert, so NOTIFY_BEARER_TOKEN opens this
 * route alone, and ALERT_BEARER_TOKEN stays with Uptime Kuma. Neither opens the other's
 * route. The route shipped on the alert token in PET-579, and PET-584 split it.
 *
 * WHY `content` AND NOT AN EMBED. Pedro reads this on a phone, and the notification
 * preview shows a message's content. The sender's name leads the first line, so the
 * preview says who is talking.
 */
import type { Request, Response } from 'express';
import { z } from 'zod';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type Client, type DMChannel } from 'discord.js';
import { config } from '../../config.js';
import { logger } from '../../utils/index.js';
import { stampPost } from '../alertLog.js';

// Discord caps message content at 2000 characters. The header takes at most 105 of them
// (`**` + 100 + `**` + a newline), so the message gets the rest with room to spare.
const NotifySchema = z.object({
  from: z.string().trim().min(1).max(100),
  message: z.string().trim().min(1).max(1800),
  /** `report`: a routine finding list. The dashboard keeps it when it can, and the DM is the fallback. */
  kind: z.enum(['report']).optional(),
});

/**
 * The first link in the message that may become a tap (PET-1092): an https URL on GitHub or pdlab.dev.
 * A sender can type anything, so no other host ever becomes a button.
 */
export function tapUrl(message: string): string | null {
  for (const raw of message.match(/https:\/\/[^\s<>()[\]"'`]+/g) ?? []) {
    try {
      const u = new URL(raw.replace(/[.,;:!?*_]+$/, ''));
      const ours = u.hostname === 'github.com' || u.hostname === 'pdlab.dev' || u.hostname.endsWith('.pdlab.dev');
      if (ours && !u.username && !u.password && u.href.length <= 500) return u.href;
    } catch {
      // Not a URL.
    }
  }
  return null;
}

/** Where a report goes when the dashboard is listening. Returns false when it cannot keep it, so the DM still goes. */
export type KeepReport = (from: string, message: string, at: Date) => boolean;

export function createNotifyHandler(client: Client, keep: KeepReport = () => false) {
  return async function notifyHandler(req: Request, res: Response): Promise<void> {
    // The bearer check /v1/alert uses, against this route's own token.
    const expected = config.httpServer.notifyToken;
    const got = (req.header('authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!expected || got.length !== expected.length || got !== expected) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }

    const parsed = NotifySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'bad payload', detail: parsed.error.issues.slice(0, 3) });
      return;
    }

    const { from, message, kind } = parsed.data;
    if (kind === 'report') {
      try {
        if (keep(from, message, new Date())) {
          // Log who and how long, never the body.
          logger.info(`/v1/notify kept a report from ${from} for the dashboard (${message.length} chars)`);
          res.json({ ok: true, action: 'kept' });
          return;
        }
      } catch (err) {
        logger.error(`/v1/notify could not keep a report, so it DMs: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    try {
      const user = await client.users.fetch(config.discord.ownerUserId);
      const dm = (await user.createDM()) as DMChannel;
      // A sender can type anything, so no mention in it may ping anyone.
      const stamp = stampPost('notify', from, message);
      const url = tapUrl(message);
      const components = url ? [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setLabel('Open').setStyle(ButtonStyle.Link).setURL(url))] : [];
      const body = { content: `**${from}**\n${message}\n${stamp.line}`, allowedMentions: { parse: [] } };
      // The button is a convenience. A URL Discord refuses must not cost him the message.
      const sent = await (components.length
        ? dm.send({ ...body, components }).catch((err: unknown) => {
            logger.warn(`/v1/notify: Discord refused the button (${err instanceof Error ? err.name : 'unknown'}), sending the text alone`);
            return dm.send(body);
          })
        : dm.send(body));
      stamp.record();
      // Log who and which message, never the body: it is a private note to Pedro.
      logger.info(`/v1/notify delivered a message from ${from} as ${sent.id} (${stamp.id})`);
      res.json({ ok: true, action: 'sent', channelId: dm.id, messageId: sent.id, ref: stamp.id });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      logger.error(`/v1/notify could not DM the owner: ${detail}`);
      res.status(502).json({ error: 'discord delivery failed', detail: detail.slice(0, 300) });
    }
  };
}

export default createNotifyHandler;

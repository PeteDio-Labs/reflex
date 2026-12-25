/**
 * POST /v1/bell: ring one chat by posting an id-only comment on the PR it registered (CHG-0015).
 * Same bearer as /v1/notify, which lab-agent already holds. The body is `{chat, id}` and nothing from the journal.
 */
import type { Request, Response } from 'express';
import { z } from 'zod';
import { config } from '../../config.js';
import { logger } from '../../utils/index.js';
import { BUS_ID, CHAT_NUMBER, ring, type BellGithub } from '../../bell/ring.js';

const BellSchema = z.object({ chat: z.string().regex(CHAT_NUMBER), id: z.string().regex(BUS_ID) });

export function createBellHandler(github: () => BellGithub | null) {
  return async function bellHandler(req: Request, res: Response): Promise<void> {
    const expected = config.httpServer.notifyToken;
    const got = (req.header('authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!expected || got.length !== expected.length || got !== expected) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    const parsed = BellSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'bad payload' });
      return;
    }
    const gh = github();
    if (!gh) {
      res.status(503).json({ error: 'the desk GitHub App is not running' });
      return;
    }
    try {
      const out = await ring(parsed.data.chat, parsed.data.id, { github: gh, registryRepo: process.env.BELL_REGISTRY_REPO?.trim() || undefined });
      // Ids, numbers and a fixed reason. Never a body.
      logger.info(`[Bell] chat ${parsed.data.chat} ${parsed.data.id}: ${out.outcome}${'reason' in out ? ` (${out.reason})` : ''}`);
      res.json(out);
    } catch (err) {
      logger.error(`[Bell] chat ${parsed.data.chat} ${parsed.data.id} failed: ${err instanceof Error ? err.message : String(err)}`);
      res.status(502).json({ error: 'the ring failed' });
    }
  };
}

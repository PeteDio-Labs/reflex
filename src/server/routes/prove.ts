/**
 * POST /v1/prove/alert: a silent alert drill for Pulse's `run_check reflex`.
 *
 * It runs the same triager a real DOWN uses, on a made-up monitor that is fixed here, and answers with flags and
 * a request ID. It sends no Discord message, records no incident and takes no input, so a caller cannot make it
 * say or do anything else. The model's words are not returned.
 *
 * The bearer is LAB_ASK_TOKEN, which Reflex and Pulse both hold, so the route adds no secret.
 */
import { timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import type { Client } from 'discord.js';
import { config } from '../../config.js';
import { logger } from '../../utils/index.js';
import { currentRequestId } from '../../utils/requestId.js';
import { TRIAGE_BUSY, type Triager } from '../triage.js';

/** 223 is Vault, so the alert skill reads a real guest. */
export const DRILL = { monitor: 'Prove-it drill 223', detail: 'Drill only: this is not a real outage.' };

export function createProveAlertHandler(client: Client, triager: Triager | null, token: () => string = () => config.lab.token) {
  let busy = false;
  return async function handler(req: Request, res: Response): Promise<void> {
    const got = Buffer.from((req.header('authorization') ?? '').replace(/^Bearer\s+/i, ''));
    const want = Buffer.from(token());
    if (!want.length || got.length !== want.length || !timingSafeEqual(got, want)) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    if (busy) {
      res.status(429).json({ error: 'a drill is already running' });
      return;
    }
    busy = true;
    try {
      const result = triager ? await triager(DRILL).catch(() => null) : null;
      const answered = result !== null && result !== TRIAGE_BUSY;
      const triage = {
        configured: triager !== null,
        answered,
        by: answered ? (result.by ?? 'local') : undefined,
        evidenceLines: answered ? (result.evidence?.length ?? 0) : 0,
      };
      // This line is Reflex's hop in the trace.
      logger.info(`[prove] alert drill answered=${answered} by=${triage.by ?? 'none'}`);
      res.json({ ok: true, requestId: currentRequestId(), discordReady: client.isReady?.() === true, triage });
    } finally {
      busy = false;
    }
  };
}

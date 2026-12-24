/**
 * GET /v1/needs and GET /v1/changes: what waits on Pedro, and how far each change is (CHG-0037).
 *
 * petedio-pm's tracker job writes `tracker/needs.json` and `tracker/changes.json` each ten minutes. Each route
 * reads one of them with the merge desk's GitHub client, the same way /v1/tracker does, and passes it on with
 * its age. Pulse's `list_needs` and `change_progress` are the intended callers.
 *
 * ⚠ A FAILED READ IS AN ERROR, NEVER AN EMPTY LIST. A missing file, a body that is not the expected shape, and a
 * desk that is off each answer 502 or 503.
 */
import type { Request, Response } from 'express';
import { z } from 'zod';
import { config } from '../../config.js';
import { logger } from '../../utils/index.js';
import { authorized, deskReader, TRACKER_REPO, type TrackerReader } from './tracker.js';

const CACHE_MS = 60_000;

const header = { updated: z.string(), mirror_read_at: z.string(), coverage: z.string() };

export const NeedsFile = z.object({
  ...header,
  items: z.array(
    z.object({
      order: z.number(),
      step: z.string().nullable(),
      what: z.string(),
      kind: z.string(),
      pets: z.array(z.string()),
      changes: z.array(z.string()),
      link: z.string().nullable(),
      check: z.string(),
    }),
  ),
  done: z.array(z.object({ id: z.string(), why: z.string() })),
});

export const ChangesFile = z.object({
  ...header,
  changes: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      idea_by: z.string(),
      state: z.string(),
      percent: z.number(),
      done: z.number(),
      total: z.number(),
      live: z.number(),
      merged: z.number(),
      parked: z.array(z.string()),
      waits_on: z.array(z.string()),
      left: z.array(z.string()),
      epics: z.array(z.object({ id: z.string(), done: z.number(), total: z.number() })),
      tickets: z.array(z.object({ id: z.string(), state: z.string(), name: z.string() })),
      prs: z.array(z.object({ repo: z.string(), number: z.number(), state: z.string() })),
      applies: z.string(),
    }),
  ),
});

export type Needs = z.infer<typeof NeedsFile>;
export type Changes = z.infer<typeof ChangesFile>;

/** `source`, `token` and `now` are parameters so a test needs no desk, no environment and no clock. */
export function lookupHandler(
  path: 'tracker/needs.json' | 'tracker/changes.json',
  shape: z.ZodType<object>,
  source: () => TrackerReader | null = deskReader,
  token: () => string = () => config.lab.token,
  now: () => number = Date.now,
) {
  let cached: { at: number; body: object } | null = null;
  return async function handler(req: Request, res: Response): Promise<void> {
    if (!authorized(req, token())) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    if (cached && now() - cached.at < CACHE_MS) {
      res.json(cached.body);
      return;
    }
    const read = source();
    if (!read) {
      res.status(503).json({ error: 'desk_off', detail: 'the merge desk is off or misconfigured, so Reflex holds no GitHub client' });
      return;
    }
    try {
      const text = await read(path);
      if (text === null) {
        res.status(502).json({ error: 'file_missing', detail: `${TRACKER_REPO} has no ${path} on main` });
        return;
      }
      const parsed = shape.safeParse(JSON.parse(text));
      if (!parsed.success) throw new Error(`${path} is not the expected shape (${parsed.error.issues[0]?.path.join('.') ?? '?'})`);
      const body = { ok: true, source: `${TRACKER_REPO}:${path}`, ...parsed.data };
      cached = { at: now(), body };
      res.json(body);
    } catch (err) {
      const detail = (err instanceof Error ? err.message : String(err)).slice(0, 200);
      logger.error(`lookup ${path}: ${detail}`);
      res.status(502).json({ error: 'file_unread', detail });
    }
  };
}

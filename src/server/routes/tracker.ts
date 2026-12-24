/**
 * GET /v1/tracker: what waits on Pedro, read from petedio-pm's `tracker/open.json`.
 *
 * The tracker job in petedio-pm reads the lab-write taps and the open PRs in every repo each
 * ten minutes and commits the result. This route reads that one file with the merge desk's
 * GitHub client and answers a cut of it: the taps, the PRs routed to Pedro, a count per owner
 * and the merged count for the day. Pulse's `get_glance` tool is the only intended caller.
 *
 * The bearer is LAB_ASK_TOKEN, which Reflex and Pulse both hold, so the route adds no secret.
 * With that token empty the route refuses every caller.
 *
 * ⚠ A FAILED READ IS AN ERROR, NEVER AN EMPTY LIST. A missing file, a body that is not the
 * tracker's shape, and a desk that is off each answer 502 or 503. The tracker's own `unread`
 * flag passes through, so a caller can tell "none waiting" from "could not look".
 */
import { timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { config } from '../../config.js';
import { getDeskGithub } from '../../desk/index.js';
import { logger } from '../../utils/index.js';

export const TRACKER_REPO = 'petedio-pm';
export const TRACKER_PATH = 'tracker/open.json';
const CACHE_MS = 60_000;
const MAX_ROWS = 10;

const Tracker = z.object({
  updated: z.string(),
  unread: z.boolean(),
  coverage: z.string(),
  taps: z.array(z.object({ repo: z.string(), name: z.string(), url: z.string(), since: z.string().nullable().optional() })),
  prs: z.array(z.object({ repo: z.string(), number: z.number(), title: z.string(), url: z.string(), owner: z.string(), why: z.string(), updated: z.string() })),
  merged_today: z
    .object({ date: z.string(), zone: z.string(), count: z.number(), repos_read: z.number(), repos_total: z.number(), errors: z.array(z.string()) })
    .optional(),
});

export interface TrackerCut {
  updated: string;
  unread: boolean;
  coverage: string;
  taps: Array<{ repo: string; name: string; url: string; since: string | null }>;
  tapCount: number;
  pedro: Array<{ repo: string; number: number; title: string; url: string; why: string; updated: string }>;
  pedroCount: number;
  openByOwner: Record<string, number>;
  /** null when the tracker file carries no merged count. */
  mergedToday: { date: string; zone: string; count: number; reposRead: number; reposTotal: number; complete: boolean } | null;
}

/** Cut the tracker file to what a glance needs. Throws when the text is not the tracker's shape. */
export function cutTracker(text: string): TrackerCut {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${TRACKER_PATH} is not JSON`);
  }
  const parsed = Tracker.safeParse(raw);
  if (!parsed.success) throw new Error(`${TRACKER_PATH} is not the tracker's shape (${parsed.error.issues[0]?.path.join('.') ?? '?'})`);
  const t = parsed.data;
  const pedro = t.prs.filter((p) => p.owner === 'pedro');
  const openByOwner: Record<string, number> = {};
  for (const p of t.prs) openByOwner[p.owner] = (openByOwner[p.owner] ?? 0) + 1;
  const taps = [...t.taps].sort((a, b) => (a.since ?? '').localeCompare(b.since ?? ''));
  const m = t.merged_today;
  return {
    updated: t.updated,
    unread: t.unread,
    coverage: t.coverage,
    taps: taps.slice(0, MAX_ROWS).map((x) => ({ repo: x.repo, name: x.name.slice(0, 80), url: x.url, since: x.since ?? null })),
    tapCount: taps.length,
    pedro: pedro.slice(0, MAX_ROWS).map((p) => ({ repo: p.repo, number: p.number, title: p.title.slice(0, 120), url: p.url, why: p.why.slice(0, 120), updated: p.updated })),
    pedroCount: pedro.length,
    openByOwner,
    mergedToday: m
      ? { date: m.date, zone: m.zone, count: m.count, reposRead: m.repos_read, reposTotal: m.repos_total, complete: m.errors.length === 0 && m.repos_read === m.repos_total }
      : null,
  };
}

/** The file's text, or null when the file is absent. */
export type TrackerReader = (path?: string) => Promise<string | null>;

export function deskReader(): TrackerReader | null {
  const github = getDeskGithub();
  return github ? (path = TRACKER_PATH) => github.fileText(TRACKER_REPO, path, 'main') : null;
}

export function authorized(req: Request, expected: string): boolean {
  const got = (req.header('authorization') ?? '').replace(/^Bearer\s+/i, '');
  // Byte lengths, not string lengths: timingSafeEqual throws on buffers of unequal size.
  const a = Buffer.from(got);
  const b = Buffer.from(expected);
  return Boolean(expected) && a.length === b.length && timingSafeEqual(a, b);
}

/** `source`, `token` and `now` are parameters so a test needs no desk, no environment and no clock. */
export function trackerHandler(source: () => TrackerReader | null = deskReader, token: () => string = () => config.lab.token, now: () => number = Date.now) {
  let cached: { at: number; cut: TrackerCut } | null = null;
  return async function handler(req: Request, res: Response): Promise<void> {
    if (!authorized(req, token())) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    if (cached && now() - cached.at < CACHE_MS) {
      res.json({ ok: true, source: `${TRACKER_REPO}:${TRACKER_PATH}`, cached: true, ...cached.cut });
      return;
    }
    const read = source();
    if (!read) {
      res.status(503).json({ error: 'desk_off', detail: 'the merge desk is off or misconfigured, so Reflex holds no GitHub client to read the tracker' });
      return;
    }
    try {
      const text = await read();
      if (text === null) {
        res.status(502).json({ error: 'tracker_missing', detail: `${TRACKER_REPO} has no ${TRACKER_PATH} on main` });
        return;
      }
      const cut = cutTracker(text);
      cached = { at: now(), cut };
      res.json({ ok: true, source: `${TRACKER_REPO}:${TRACKER_PATH}`, cached: false, ...cut });
    } catch (err) {
      const detail = (err instanceof Error ? err.message : String(err)).slice(0, 200);
      logger.error(`/v1/tracker: ${detail}`);
      res.status(502).json({ error: 'tracker_unread', detail });
    }
  };
}

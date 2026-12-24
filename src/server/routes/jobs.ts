/**
 * GET /v1/jobs: every lab run of the last day and its state, from the job tracker, for Pulse's list_lab_jobs.
 * The ask bearer guards it, the same as /v1/tracker. `?state=failed,waiting` narrows the list; `?limit=` cuts it.
 *
 * A tracker that is off answers 503, and one that has never read answers 503, so neither reads as "no jobs".
 * A tracker whose last pass failed still answers, with `lastError`, so the caller sees how old the list is.
 */
import type { Request, Response } from 'express';
import { config } from '../../config.js';
import { jobTracker } from '../../jobs/index.js';
import type { JobsSnapshot, JobState } from '../../jobs/tracker.js';
import { authorized } from './tracker.js';

const STATES = new Set<JobState>(['queued', 'waiting', 'running', 'stale', 'succeeded', 'failed', 'cancelled', 'ended']);
const LIMIT_MAX = 100;

export function jobsHandler(source: () => { snapshot(): JobsSnapshot } | null = jobTracker, token: () => string = () => config.lab.token) {
  return async function handler(req: Request, res: Response): Promise<void> {
    if (!authorized(req, token())) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    const t = source();
    if (!t) {
      res.status(503).json({ error: 'tracker_off', detail: 'the job tracker is off: it needs the lab-action App and a state path' });
      return;
    }
    const snap = t.snapshot();
    if (!snap.readAt) {
      res.status(503).json({ error: 'tracker_unread', detail: snap.lastError ?? 'the job tracker has not finished its first read' });
      return;
    }
    const wanted = String(req.query.state ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s): s is JobState => STATES.has(s as JobState));
    const limit = Math.min(LIMIT_MAX, Math.max(1, Number.parseInt(String(req.query.limit ?? '30'), 10) || 30));
    const matched = wanted.length ? snap.jobs.filter((j) => wanted.includes(j.state)) : snap.jobs;
    res.json({ ok: true, source: 'reflex job tracker (GitHub Actions runs)', ...snap, matched: matched.length, jobs: matched.slice(0, limit) });
  };
}

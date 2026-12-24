import { describe, expect, it } from 'bun:test';
import express from 'express';
import request from 'supertest';
import type { Job, JobsSnapshot } from '../../jobs/tracker.js';
import { jobsHandler } from './jobs.js';

const TOKEN = 'test-lab-ask-token';
const auth = { authorization: `Bearer ${TOKEN}` };

const job = (id: number, state: Job['state']): Job => ({
  id, attempt: 1, workflow: 'lab-action.yml', title: `t${id}`, state, status: 'completed', conclusion: null, event: 'workflow_dispatch',
  change: 'CHG-0030', pet: 'PET-1258', queue: null, created: '', updated: '', minutes: 1, failed: null, url: `u${id}`,
});

const snap = (over: Partial<JobsSnapshot> = {}): JobsSnapshot => ({
  readAt: '2026-12-24T20:00:00.000Z',
  lastError: null,
  journal: 'on',
  warnings: [],
  examined: { queries: 13, runs: 3, refreshed: 0, detailed: 0 },
  counts: { queued: 0, waiting: 1, running: 0, stale: 0, succeeded: 1, failed: 1, cancelled: 0, ended: 0 },
  jobs: [job(3, 'failed'), job(2, 'waiting'), job(1, 'succeeded')],
  ...over,
});

function app(s: JobsSnapshot | null) {
  const x = express();
  x.get('/j', jobsHandler(() => (s ? { snapshot: () => s } : null), () => TOKEN));
  return x;
}

describe('GET /v1/jobs', () => {
  it('refuses a missing or wrong bearer', async () => {
    await request(app(snap())).get('/j').expect(401);
    await request(app(snap())).get('/j').set({ authorization: 'Bearer nope' }).expect(401);
  });

  it('answers 503 when the tracker is off or has never read, so neither looks like no jobs', async () => {
    expect((await request(app(null)).get('/j').set(auth).expect(503)).body.error).toBe('tracker_off');
    expect((await request(app(snap({ readAt: null, lastError: 'HTTP 401' }))).get('/j').set(auth).expect(503)).body.detail).toBe('HTTP 401');
  });

  it('lists every job with what it examined, and narrows by state and limit', async () => {
    const all = (await request(app(snap())).get('/j').set(auth).expect(200)).body;
    expect(all.jobs).toHaveLength(3);
    expect(all.examined.runs).toBe(3);
    const some = (await request(app(snap())).get('/j?state=failed,waiting,bogus&limit=1').set(auth).expect(200)).body;
    expect(some.matched).toBe(2);
    expect(some.jobs.map((j: Job) => j.id)).toEqual([3]);
    const none = (await request(app(snap())).get('/j?pet=PET-9').set(auth).expect(200)).body;
    expect(none.matched).toBe(0);
  });

  it('still answers after a failed pass, with the error and the time of the last read', async () => {
    const body = (await request(app(snap({ lastError: 'HTTP 502' }))).get('/j').set(auth).expect(200)).body;
    expect(body.lastError).toBe('HTTP 502');
    expect(body.ok).toBe(false);
    expect(body.readAt).toBe('2026-12-24T20:00:00.000Z');
  });
});

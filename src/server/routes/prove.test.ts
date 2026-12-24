import { describe, expect, it } from 'bun:test';
import express from 'express';
import request from 'supertest';
import { createProveAlertHandler, DRILL } from './prove.js';
import { asyncHandler } from '../asyncHandler.js';
import { requestIdMiddleware } from '../../utils/requestId.js';
import type { Triager } from '../triage.js';

const app = (triager: Triager | null, send: () => void = () => {}) => {
  const client = { isReady: () => true, users: { fetch: async () => { send(); return {}; } } } as never;
  const a = express();
  a.use(requestIdMiddleware);
  a.post('/v1/prove/alert', asyncHandler(createProveAlertHandler(client, triager, () => 'ask-token')));
  return a;
};
const post = (a: express.Express, token = 'ask-token') => request(a).post('/v1/prove/alert').set('authorization', `Bearer ${token}`);

describe('the alert drill', () => {
  it('refuses a wrong bearer', async () => {
    await post(app(null), 'nope').expect(401);
  });

  it('runs the triager on its fixed input, returns no model words and touches no Discord user', async () => {
    const seen: unknown[] = [];
    let sent = 0;
    const triager: Triager = async (i) => { seen.push(i); return { act: true, why: 'secret words', step: 'more words', evidence: ['a', 'b'] }; };
    const res = await post(app(triager, () => sent++)).send({ monitor: 'attacker' }).expect(200);
    expect(seen).toEqual([DRILL]);
    expect(res.body).toMatchObject({ discordReady: true, triage: { configured: true, answered: true, by: 'local', evidenceLines: 2 } });
    expect(res.body.requestId).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(res.body)).not.toContain('words');
    expect(sent).toBe(0);
  });

  it('says so when triage is off or fails', async () => {
    expect((await post(app(null)).expect(200)).body.triage).toMatchObject({ configured: false, answered: false });
    expect((await post(app(async () => { throw new Error('x'); })).expect(200)).body.triage.answered).toBe(false);
  });
});

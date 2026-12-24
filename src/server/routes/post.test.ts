/**
 * POST /v1/post: the hub. Only a page reaches Discord, every event is recorded, and a repeat
 * inside the window is recorded and not posted again.
 */
import { describe, it, expect, beforeEach, vi } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { createPostHandler } from './post.js';
import { RepeatGate, REPEAT_WINDOW_MS, type Poster } from '../../hub/hub.js';
import { config } from '../../config.js';
import { listPostsTool } from '../../lab/tools/alerts.js';

const TOKEN = config.httpServer.notifyToken || 'test-notify-token';
let log = '';

function app(poster: Poster, gate?: RepeatGate, synapse: Poster | null = null) {
  const a = express();
  a.use(express.json());
  a.post('/v1/post', createPostHandler(poster, gate, synapse));
  return a;
}
const send = (a: express.Express, body: unknown, auth = TOKEN) =>
  request(a).post('/v1/post').set('authorization', `Bearer ${auth}`).send(body as object);
const events = () => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { id: string; kind: string; severity: string; outcome: string });

beforeEach(() => {
  log = join(mkdtempSync(join(tmpdir(), 'hub-')), 'alerts.jsonl');
  config.alerts.logPath = log;
});

describe('the hub', () => {
  it('refuses a request with the wrong bearer and records nothing', async () => {
    const poster = { post: vi.fn() };
    await send(app(poster), { from: 'a', message: 'b', severity: 'page' }, 'nope').expect(401);
    expect(poster.post).not.toHaveBeenCalled();
  });
  it('posts a page with its ID and records it', async () => {
    const poster = { post: vi.fn(async () => ({ messageId: 'm1' })) };
    const res = await send(app(poster), { from: 'metric-alerts', message: 'disk full', severity: 'page' }).expect(200);
    expect(res.body).toMatchObject({ ok: true, outcome: 'posted', messageId: 'm1' });
    expect(poster.post).toHaveBeenCalledWith(`**metric-alerts**\ndisk full\n-# ref ${res.body.id}`);
    expect(events()).toEqual([expect.objectContaining({ id: res.body.id, kind: 'hub', severity: 'page', outcome: 'posted' })]);
  });
  it.each(['digest', 'info', 'log'])('records a %s and posts nothing', async (severity) => {
    const poster = { post: vi.fn() };
    const res = await send(app(poster), { from: 'x', message: 'routine', severity }).expect(200);
    expect(res.body.outcome).toBe('recorded');
    expect(poster.post).not.toHaveBeenCalled();
    expect(events()[0]).toMatchObject({ severity, outcome: 'recorded' });
  });
  it('treats a missing severity as record only, so an unknown sender cannot ping anyone', async () => {
    const poster = { post: vi.fn() };
    const res = await send(app(poster), { from: 'new-sender', message: 'hello' }).expect(200);
    expect(res.body.outcome).toBe('recorded');
    expect(poster.post).not.toHaveBeenCalled();
  });
  it('records a mistyped severity as sent and posts nothing', async () => {
    const poster = { post: vi.fn() };
    const res = await send(app(poster), { from: 'x', message: 'm', severity: 'urgent' }).expect(200);
    expect(res.body.outcome).toBe('recorded');
    expect(poster.post).not.toHaveBeenCalled();
    expect(events()[0]).toMatchObject({ severity: 'urgent', outcome: 'recorded' });
  });
  it('does not let one sender suppress another through a colon in its name', async () => {
    const poster = { post: vi.fn(async () => ({ messageId: 'm' })) };
    const a = app(poster);
    await send(a, { from: 'a:b', message: 'm', severity: 'page', key: 'c' });
    expect((await send(a, { from: 'a', message: 'm', severity: 'page', key: 'b:c' })).body.outcome).toBe('posted');
  });
  it('records a repeat of the same key and does not post it twice, then posts again after the window', async () => {
    let t = 1_000_000;
    const gate = new RepeatGate(() => t);
    const poster = { post: vi.fn(async () => ({ messageId: 'm' })) };
    const a = app(poster, gate);
    const body = { from: 'watchdog', message: 'down', severity: 'page', key: 'vault' };
    expect((await send(a, body)).body.outcome).toBe('posted');
    expect((await send(a, body)).body.outcome).toBe('repeat');
    expect(poster.post).toHaveBeenCalledTimes(1);
    t += REPEAT_WINDOW_MS + 1;
    expect((await send(a, body)).body.outcome).toBe('posted');
    expect(poster.post).toHaveBeenCalledTimes(2);
  });
  it('answers 502 and records failed when Discord refuses, and the retry is not a repeat', async () => {
    let fail = true;
    const poster = { post: vi.fn(async () => { if (fail) throw new Error('discord down'); return { messageId: 'm' }; }) };
    const a = app(poster);
    const body = { from: 'w', message: 'down', severity: 'page', key: 'k' };
    const bad = await send(a, body).expect(502);
    expect(bad.body.outcome).toBe('failed');
    fail = false;
    expect((await send(a, body)).body.outcome).toBe('posted');
    expect(events().map((e) => e.outcome)).toEqual(['failed', 'posted']);
  });
  it('list_posts shows a recorded event that was not posted', async () => {
    const a = app({ post: vi.fn(async () => ({ messageId: 'm' })) });
    await send(a, { from: 'x', message: 'routine', severity: 'info' });
    await send(a, { from: 'y', message: 'boom', severity: 'page' });
    const res = (await listPostsTool(log).run({ outcome: 'recorded' })) as { source: string; data: { events: { outcome: string }[] } };
    expect(res.data.events).toHaveLength(1);
    expect(res.data.events[0]!.outcome).toBe('recorded');
    expect(res.source).toContain('2 lines');
    await expect(listPostsTool(`${log}.missing`).run({})).rejects.toThrow(/cannot be read/);
  });

  describe('the Synapse bot', () => {
    const ask = { from: 'Claude via lab MCP', message: 'needs you', severity: 'page', bot: 'synapse' };
    it('carries a page that asks for it, and the record says so', async () => {
      const reflex = { post: vi.fn() };
      const synapse = { post: vi.fn(async () => ({ messageId: 's1' })) };
      const res = await send(app(reflex, undefined, synapse), ask).expect(200);
      expect(res.body).toMatchObject({ outcome: 'posted', messageId: 's1', via: 'synapse' });
      expect(reflex.post).not.toHaveBeenCalled();
      expect(events()[0]).toMatchObject({ outcome: 'posted', via: 'synapse' });
    });
    it('falls back to Reflex when Synapse cannot send, and the page still arrives', async () => {
      const reflex = { post: vi.fn(async () => ({ messageId: 'r1' })) };
      const synapse = { post: vi.fn(async () => { throw new Error('Synapse send answered HTTP 403, Discord code 50007'); }) };
      const res = await send(app(reflex, undefined, synapse), ask).expect(200);
      expect(res.body).toMatchObject({ outcome: 'posted', messageId: 'r1', via: 'reflex' });
      expect(events()[0]).toMatchObject({ via: 'reflex' });
    });
    it('answers 502 and does not hold the repeat window when both bots fail, so a retry still posts', async () => {
      let reflexUp = false;
      const reflex: Poster = { post: async () => { if (!reflexUp) throw new Error('discord down'); return { messageId: 'r9' }; } };
      const synapse: Poster = { post: async () => { throw new Error('Synapse send answered HTTP 500'); } };
      const a = app(reflex, new RepeatGate(), synapse);
      await send(a, { ...ask, key: 'k1' }).expect(502);
      reflexUp = true;
      const res = await send(a, { ...ask, key: 'k1' }).expect(200);
      expect(res.body).toMatchObject({ outcome: 'posted', via: 'reflex' });
    });
    it('holds a repeat key for a Synapse page too', async () => {
      const synapse = { post: vi.fn(async () => ({ messageId: 's2' })) };
      const a = app({ post: vi.fn() }, new RepeatGate(), synapse);
      await send(a, { ...ask, key: 'same' }).expect(200);
      const res = await send(a, { ...ask, key: 'same' }).expect(200);
      expect(res.body.outcome).toBe('repeat');
      expect(synapse.post).toHaveBeenCalledTimes(1);
    });
    it('refuses a bot it does not know', async () => {
      await send(app({ post: vi.fn() }), { ...ask, bot: 'other' }).expect(400);
    });
    it('uses Reflex when no Synapse bot is configured', async () => {
      const reflex = { post: vi.fn(async () => ({ messageId: 'r2' })) };
      const res = await send(app(reflex), ask).expect(200);
      expect(res.body).toMatchObject({ via: 'reflex' });
    });
    it('keeps every other sender on Reflex, even with Synapse configured', async () => {
      const reflex = { post: vi.fn(async () => ({ messageId: 'r3' })) };
      const synapse = { post: vi.fn() };
      await send(app(reflex, undefined, synapse), { from: 'metric-alerts', message: 'disk', severity: 'page' }).expect(200);
      expect(synapse.post).not.toHaveBeenCalled();
    });
    it('a digest that asks for Synapse still posts nothing', async () => {
      const synapse = { post: vi.fn() };
      const res = await send(app({ post: vi.fn() }, undefined, synapse), { ...ask, severity: 'digest' }).expect(200);
      expect(res.body.outcome).toBe('recorded');
      expect(synapse.post).not.toHaveBeenCalled();
    });
    it('sends link buttons through Synapse, which needs no listener for them', async () => {
      const synapse = { post: vi.fn(async () => ({ messageId: 's3' })) };
      const taps = [{ label: 'Open', url: 'https://x.dev/a' }];
      const res = await send(app({ post: vi.fn() }, undefined, synapse), { ...ask, taps }).expect(200);
      expect(res.body).toMatchObject({ via: 'synapse' });
      expect(synapse.post).toHaveBeenCalledWith(expect.any(String), { taps });
    });
    const actions = [{ id: 'go', label: 'Go' }];
    it('sends quick actions through Synapse while it can receive the press', async () => {
      const synapse = { post: vi.fn(async () => ({ messageId: 's4' })), takesActions: () => true };
      const res = await send(app({ post: vi.fn() }, undefined, synapse), { ...ask, actions }).expect(200);
      expect(res.body).toMatchObject({ via: 'synapse' });
      expect(synapse.post).toHaveBeenCalledWith(expect.any(String), { actions, alertId: res.body.id });
    });
    it('keeps quick actions on Reflex while Synapse cannot receive the press', async () => {
      const reflex = { post: vi.fn(async () => ({ messageId: 'r4' })) };
      const synapse = { post: vi.fn(), takesActions: () => false };
      const res = await send(app(reflex, undefined, synapse), { ...ask, actions }).expect(200);
      expect(res.body).toMatchObject({ via: 'reflex' });
      expect(synapse.post).not.toHaveBeenCalled();
    });
    it('falls back to Reflex with the same buttons when Discord refuses Synapse', async () => {
      const reflex = { post: vi.fn(async () => ({ messageId: 'r5' })) };
      const synapse = { post: vi.fn(async () => { throw new Error('Synapse send answered HTTP 403, Discord code 50278'); }), takesActions: () => true };
      const res = await send(app(reflex, undefined, synapse), { ...ask, actions }).expect(200);
      expect(reflex.post).toHaveBeenCalledWith(expect.any(String), { actions, alertId: res.body.id });
    });
  });

  describe('taps on a report (PET-1092)', () => {
    it('passes up to five https taps to the poster on a page', async () => {
      const poster = { post: vi.fn(async () => ({ messageId: 'm2' })) };
      const taps = [{ label: 'Open the PR', url: 'https://github.com/PeteDio-Labs/reflex/pull/1' }];
      const res = await send(app(poster), { from: 'weekly-report', message: 'Week ready', severity: 'page', taps }).expect(200);
      expect(poster.post).toHaveBeenCalledWith(`**weekly-report**\nWeek ready\n-# ref ${res.body.id}`, { taps });
    });
    it('refuses a non-https tap, more than five taps and an unknown tap field, and posts nothing', async () => {
      const poster = { post: vi.fn() };
      const ok = { label: 'a', url: 'https://x.dev/a' };
      await send(app(poster), { from: 'a', message: 'b', severity: 'page', taps: [{ label: 'a', url: 'http://x.dev/a' }] }).expect(400);
      await send(app(poster), { from: 'a', message: 'b', severity: 'page', taps: [{ label: 'a', url: 'javascript:alert(1)' }] }).expect(400);
      await send(app(poster), { from: 'a', message: 'b', severity: 'page', taps: Array(6).fill(ok) }).expect(400);
      await send(app(poster), { from: 'a', message: 'b', severity: 'page', taps: [{ ...ok, x: 1 }] }).expect(400);
      expect(poster.post).not.toHaveBeenCalled();
    });
    it('records a digest report with taps and posts nothing', async () => {
      const poster = { post: vi.fn() };
      const res = await send(app(poster), { from: 'r', message: 'm', severity: 'digest', taps: [{ label: 'a', url: 'https://x.dev/a' }] }).expect(200);
      expect(res.body.outcome).toBe('recorded');
      expect(poster.post).not.toHaveBeenCalled();
    });
  });
});

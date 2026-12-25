/**
 * POST /v1/alert — the path Uptime Kuma's 19 monitors now depend on.
 *
 * Auth and schema are characterization: they ship today and must not move. The
 * send-once-then-edit behaviour is PET-384 (UC-1, UC-7).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'bun:test';
import request from 'supertest';
import { createApp } from '../index.js';
import { reset, heldCount, activeBatches, isInBatch } from '../alertStore.js';
import { config } from '../../config.js';
import { parseWindows } from '../decider.js';
import { resetBaseline } from '../baseline.js';

const TOKEN = 'test-alert-token';

function fakeDiscord() {
  const edit = vi.fn().mockResolvedValue(undefined);
  const messages = { fetch: vi.fn().mockResolvedValue({ edit }) };
  const send = vi.fn(async () => ({ id: `msg-${send.mock.calls.length}` }));
  const dm = { id: 'dm-1', send, messages };
  const client = { users: { fetch: vi.fn().mockResolvedValue({ createDM: vi.fn().mockResolvedValue(dm) }) } };
  return { client: client as never, send, edit, messages };
}

const downPayload = (name: string, msg = 'connect ECONNREFUSED') => ({
  heartbeat: { status: 0, msg, time: '2026-09-10 04:00:00' },
  monitor: { name },
});
const upPayload = (name: string) => ({ heartbeat: { status: 1, msg: 'OK', time: '2026-09-10 04:05:00' }, monitor: { name } });

beforeEach(() => reset());

describe('auth', () => {
  it('refuses a request with no bearer', async () => {
    const { client } = fakeDiscord();
    await request(createApp(client)).post('/v1/alert').send(downPayload('vault')).expect(401);
  });

  it('refuses a wrong bearer', async () => {
    const { client, send } = fakeDiscord();
    await request(createApp(client))
      .post('/v1/alert')
      .set('authorization', 'Bearer wrong-token-here')
      .send(downPayload('vault'))
      .expect(401);
    expect(send).not.toHaveBeenCalled();
  });

  // PET-584: sessions on claude-247 and codex-248 hold the notify token, and must not be
  // able to post a fake DOWN with it.
  it('refuses the notify bearer', async () => {
    const { client, send } = fakeDiscord();
    await request(createApp(client))
      .post('/v1/alert')
      .set('authorization', 'Bearer test-notify-token')
      .send(downPayload('vault'))
      .expect(401);
    expect(send).not.toHaveBeenCalled();
  });

  it('accepts the configured bearer', async () => {
    const { client } = fakeDiscord();
    await request(createApp(client))
      .post('/v1/alert')
      .set('authorization', `Bearer ${TOKEN}`)
      .send(downPayload('vault'))
      .expect(200);
  });
});

describe('payload', () => {
  it('rejects a monitor name that is not a string', async () => {
    const { client } = fakeDiscord();
    await request(createApp(client))
      .post('/v1/alert')
      .set('authorization', `Bearer ${TOKEN}`)
      .send({ monitor: { name: 42 } })
      .expect(400);
  });

  it('ignores unknown keys so a Kuma upgrade cannot break alerting', async () => {
    const { client } = fakeDiscord();
    await request(createApp(client))
      .post('/v1/alert')
      .set('authorization', `Bearer ${TOKEN}`)
      .send({ ...downPayload('vault'), somethingNew: { nested: true } })
      .expect(200);
  });
});

describe('a monitor that goes down', () => {
  it('sends one DM', async () => {
    const { client, send } = fakeDiscord();
    const res = await request(createApp(client))
      .post('/v1/alert')
      .set('authorization', `Bearer ${TOKEN}`)
      .send(downPayload('vault'))
      .expect(200);
    expect(res.body).toMatchObject({ ok: true, action: 'sent' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  // ── UC-1 ────────────────────────────────────────────────────────────────────
  it('edits rather than sending a second DM when it is still down', async () => {
    const { client, send, edit } = fakeDiscord();
    const app = createApp(client);
    const post = (body: unknown) =>
      request(app).post('/v1/alert').set('authorization', `Bearer ${TOKEN}`).send(body as object);

    await post(downPayload('vault')).expect(200);
    const second = await post(downPayload('vault')).expect(200);

    expect(second.body).toMatchObject({ action: 'edited' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(edit).toHaveBeenCalledTimes(1);
  });

  it('survives Kuma resending the same heartbeat twenty times', async () => {
    const { client, send } = fakeDiscord();
    const app = createApp(client);
    for (let i = 0; i < 20; i++) {
      await request(app).post('/v1/alert').set('authorization', `Bearer ${TOKEN}`).send(downPayload('vault')).expect(200);
    }
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('says how long it has been down once it has seen more than one beat', async () => {
    const { client, edit } = fakeDiscord();
    const app = createApp(client);
    const post = () => request(app).post('/v1/alert').set('authorization', `Bearer ${TOKEN}`).send(downPayload('vault'));
    await post();
    await post();
    const embed = edit.mock.calls[0]![0].embeds[0];
    expect(JSON.stringify(embed)).toMatch(/2 checks|down for/i);
  });
});

// ── UC-7 ──────────────────────────────────────────────────────────────────────
describe('a storm', () => {
  it('puts a node reboot in one DM, not nineteen', async () => {
    const { client, send, edit } = fakeDiscord();
    const app = createApp(client);
    const monitors = ['vault', 'zot', 'plex', 'sonarr', 'radarr', 'lidarr', 'seerr', 'qbit'];
    for (const m of monitors) {
      await request(app).post('/v1/alert').set('authorization', `Bearer ${TOKEN}`).send(downPayload(m)).expect(200);
    }
    expect(send).toHaveBeenCalledTimes(1);
    expect(edit).toHaveBeenCalledTimes(monitors.length - 1);
  });

  it('names every monitor in the rolled-up message', async () => {
    const { client, edit } = fakeDiscord();
    const app = createApp(client);
    for (const m of ['vault', 'zot', 'plex']) {
      await request(app).post('/v1/alert').set('authorization', `Bearer ${TOKEN}`).send(downPayload(m)).expect(200);
    }
    const last = JSON.stringify(edit.mock.calls.at(-1)![0]);
    expect(last).toContain('vault');
    expect(last).toContain('zot');
    expect(last).toContain('plex');
  });
});

describe('recovery', () => {
  it('edits the original message rather than posting a second one', async () => {
    const { client, send, edit } = fakeDiscord();
    const app = createApp(client);
    await request(app).post('/v1/alert').set('authorization', `Bearer ${TOKEN}`).send(downPayload('vault')).expect(200);
    const res = await request(app).post('/v1/alert').set('authorization', `Bearer ${TOKEN}`).send(upPayload('vault')).expect(200);

    expect(res.body).toMatchObject({ action: 'edited' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(edit).toHaveBeenCalledTimes(1);
  });

  it('posts a standalone message for a recovery it never saw fail', async () => {
    const { client, send } = fakeDiscord();
    const res = await request(createApp(client))
      .post('/v1/alert')
      .set('authorization', `Bearer ${TOKEN}`)
      .send(upPayload('mystery'))
      .expect(200);
    expect(res.body).toMatchObject({ action: 'sent' });
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('when Discord refuses', () => {
  it('answers 502 with the reason instead of swallowing it', async () => {
    const client = {
      users: { fetch: vi.fn().mockRejectedValue(new Error('50007: Cannot send messages to this user')) },
    } as never;
    const res = await request(createApp(client))
      .post('/v1/alert')
      .set('authorization', `Bearer ${TOKEN}`)
      .send(downPayload('vault'))
      .expect(502);
    expect(res.body.detail).toContain('50007');
  });

  it('does not record a message it failed to send', async () => {
    const client = { users: { fetch: vi.fn().mockRejectedValue(new Error('50007')) } } as never;
    const app = createApp(client);
    await request(app).post('/v1/alert').set('authorization', `Bearer ${TOKEN}`).send(downPayload('vault')).expect(502);

    const { client: good, send } = fakeDiscord();
    await request(createApp(good)).post('/v1/alert').set('authorization', `Bearer ${TOKEN}`).send(downPayload('vault')).expect(200);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('a DOWN whose send Discord refuses', () => {
  const post = (app: ReturnType<typeof createApp>, body: object) => request(app).post('/v1/alert').set('authorization', `Bearer ${TOKEN}`).send(body);

  it('keeps no open incident, so the sweep and the next DOWN can announce it', async () => {
    const d = fakeDiscord();
    const app = createApp(d.client);
    d.send.mockRejectedValueOnce(new Error('503: Service Unavailable'));
    await post(app, downPayload('vault')).expect(502);
    expect(isInBatch('vault')).toBe(false);
    await post(app, downPayload('vault')).expect(200);
    expect(d.send).toHaveBeenCalledTimes(2);
  });

  it('drops only the monitor that joined when neither the edit nor the send lands', async () => {
    const d = fakeDiscord();
    const app = createApp(d.client);
    await post(app, downPayload('vault')).expect(200);
    d.edit.mockRejectedValueOnce(new Error('503'));
    d.send.mockRejectedValueOnce(new Error('503'));
    await post(app, downPayload('plane')).expect(502);
    expect(isInBatch('plane')).toBe(false);
    expect(isInBatch('vault')).toBe(true);
  });

  it('keeps a monitor that a concurrent send showed, when its own send fails late', async () => {
    const d = fakeDiscord();
    const app = createApp(d.client);
    let fail!: (e: Error) => void;
    d.send.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    const first = post(app, downPayload('vault')).then((r) => r);
    while (d.send.mock.calls.length < 1) await Bun.sleep(1);
    await post(app, downPayload('vault')).expect(200);
    fail(new Error('503'));
    expect((await first).status).toBe(502);
    expect(isInBatch('vault')).toBe(true);
  });

  it('keeps an announced monitor when a later beat cannot be shown', async () => {
    const d = fakeDiscord();
    const app = createApp(d.client);
    await post(app, downPayload('vault')).expect(200);
    d.edit.mockRejectedValueOnce(new Error('503'));
    d.send.mockRejectedValueOnce(new Error('503'));
    await post(app, downPayload('vault')).expect(502);
    expect(isInBatch('vault')).toBe(true);
  });
});

describe('health', () => {
  it('answers without auth and reports what it is holding', async () => {
    const { client } = fakeDiscord();
    const res = await request(createApp(client)).get('/health').expect(200);
    expect(res.body).toMatchObject({ ok: true, service: 'pete-bot-http' });
    expect(res.body).toHaveProperty('alertBatches');
  });

  it('404s an unknown path as JSON', async () => {
    const { client } = fakeDiscord();
    await request(createApp(client)).get('/nope').expect(404).expect('Content-Type', /json/);
  });
});

// ── PET-436: the 2026-09-15 shape ────────────────────────────────────────────
describe('recoveries whose outage was never seen', () => {
  it('sends exactly one DM when some DOWNs were lost and every UP arrives', async () => {
    const { client, send, edit } = fakeDiscord();
    const app = createApp(client);
    const post = (body: unknown) => request(app).post('/v1/alert').set('authorization', `Bearer ${TOKEN}`).send(body as object);

    // dns-router and vault went down and were seen. radarr and prowlarr went down unseen.
    await post(downPayload('dns-router')).expect(200);
    await post(downPayload('vault')).expect(200);
    await post(upPayload('radarr')).expect(200);
    await post(upPayload('prowlarr')).expect(200);
    await post(upPayload('dns-router')).expect(200);
    await post(upPayload('vault')).expect(200);

    expect(send).toHaveBeenCalledTimes(1);
    expect(edit).toHaveBeenCalledTimes(5);
  });

  it('sends one message for a burst of orphans with no incident open', async () => {
    const { client, send, edit } = fakeDiscord();
    const app = createApp(client);
    const post = (body: unknown) => request(app).post('/v1/alert').set('authorization', `Bearer ${TOKEN}`).send(body as object);

    await post(upPayload('radarr')).expect(200);
    await post(upPayload('prowlarr')).expect(200);
    await post(upPayload('pve02')).expect(200);

    expect(send).toHaveBeenCalledTimes(1);
    expect(edit).toHaveBeenCalledTimes(2);
  });
});

// ── PET-492: a DOWN inside the backup window ─────────────────────────────────
describe('a maintenance window', () => {
  const originalWindows = config.alerts.maintenanceWindows;
  const originalDeadline = config.alerts.maintenanceDeadlineMs;
  const at = (iso: string, status: 0 | 1, name: string) => ({
    heartbeat: { status, msg: status ? 'OK' : 'timeout', time: iso },
    monitor: { name },
  });

  beforeEach(() => {
    config.alerts.maintenanceWindows = parseWindows('America/New_York 02:45 30');
    config.alerts.maintenanceDeadlineMs = 300_000;
    config.alerts.baselinePath = '';
    resetBaseline();
  });

  afterEach(() => {
    config.alerts.maintenanceWindows = originalWindows;
    config.alerts.maintenanceDeadlineMs = originalDeadline;
    reset();
  });

  function setup() {
    const d = fakeDiscord();
    const app = createApp(d.client);
    const post = (body: unknown) => request(app).post('/v1/alert').set('authorization', `Bearer ${TOKEN}`).send(body as object);
    return { ...d, post };
  }

  it('holds a DOWN and sends no DM, then releases it on the UP', async () => {
    const { post, send } = setup();
    const down = await post(at('2026-09-23 06:47:00', 0, 'vault')).expect(200);
    expect(down.body).toMatchObject({ action: 'held' });
    expect(heldCount()).toBe(1);

    const up = await post(at('2026-09-23 06:47:30', 1, 'vault')).expect(200);
    expect(up.body).toMatchObject({ action: 'released' });
    expect(heldCount()).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends a DOWN outside the window and closes it on the UP', async () => {
    const { post, send } = setup();
    const down = await post(at('2026-09-23 14:00:00', 0, 'vault')).expect(200);
    expect(down.body).toMatchObject({ action: 'sent' });
    const up = await post(at('2026-09-23 14:00:30', 1, 'vault')).expect(200);
    expect(up.body).toMatchObject({ action: 'edited' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('holds a repeated DOWN once', async () => {
    const { post, send } = setup();
    await post(at('2026-09-23 06:47:00', 0, 'vault')).expect(200);
    const again = await post(at('2026-09-23 06:47:20', 0, 'vault')).expect(200);
    expect(again.body).toMatchObject({ action: 'held' });
    expect(heldCount()).toBe(1);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends the DM with the window and the passed deadline when the UP never comes', async () => {
    config.alerts.maintenanceDeadlineMs = 30;
    const { post, send } = setup();
    await post(at('2026-09-23 06:47:00', 0, 'vault')).expect(200);
    await new Promise((r) => setTimeout(r, 120));

    expect(heldCount()).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
    const body = JSON.stringify(send.mock.calls[0]);
    expect(body).toContain('America/New_York 02:45');
    expect(body).toContain('deadline');
  });

  it('does not train the deadline from a recovery that missed it', async () => {
    config.alerts.maintenanceDeadlineMs = 30;
    const { post } = setup();
    await post(at('2026-09-23 06:47:00', 0, 'vault')).expect(200);
    await new Promise((r) => setTimeout(r, 120));
    const up = await post(at('2026-09-23 06:50:00', 1, 'vault')).expect(200);
    expect(up.body).toMatchObject({ action: 'edited' });
    const { stats } = await import('../baseline.js');
    expect(stats('vault')).toBeNull();
  });

  it('does not train the deadline from a replayed UP', async () => {
    const { post } = setup();
    await post(at('2026-09-23 06:47:00', 0, 'vault')).expect(200);
    const up = await post({ heartbeat: { status: 1, msg: 'up (replayed)' }, monitor: { name: 'vault' } }).expect(200);
    expect(up.body).toMatchObject({ action: 'released' });
    const { stats } = await import('../baseline.js');
    expect(stats('vault')).toBeNull();
  });

  it('does not hold a monitor already in an open incident', async () => {
    const { post, send } = setup();
    await post(at('2026-09-23 14:00:00', 0, 'vault')).expect(200);
    const again = await post(at('2026-09-23 06:47:00', 0, 'vault')).expect(200);
    expect(again.body).toMatchObject({ action: 'edited' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('waits for the reconcile sweep on restart before it announces an overdue hold', async () => {
    const { addHold } = await import('../alertStore.js');
    addHold({ monitor: 'vault', since: Date.now() - 1000, deadlineAt: Date.now() - 10, window: 'w', detail: 'd' });
    const kuma = config.alerts.reconcileKumaUrl;
    config.alerts.reconcileKumaUrl = 'http://kuma';
    try {
      const { send } = setup();
      await new Promise((r) => setTimeout(r, 80));
      expect(send).toHaveBeenCalledTimes(0);
    } finally {
      config.alerts.reconcileKumaUrl = kuma;
    }
  });

  it('sends at once on restart when a persisted hold already passed its deadline', async () => {
    const { addHold } = await import('../alertStore.js');
    addHold({ monitor: 'plane', since: Date.now() - 600_000, deadlineAt: Date.now() - 1000, window: 'w', detail: 'timeout' });
    const { send } = setup();
    await new Promise((r) => setTimeout(r, 50));
    expect(heldCount()).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

// ── PET-492: a held DOWN must survive Discord being unavailable ──────────────
describe('a held DOWN when Discord is unavailable', () => {
  const originalWindows = config.alerts.maintenanceWindows;
  const originalDeadline = config.alerts.maintenanceDeadlineMs;
  const inWindow = (status: 0 | 1, name: string) => ({
    heartbeat: { status, msg: 'timeout', time: '2026-09-23 06:47:00' },
    monitor: { name },
  });

  beforeEach(() => {
    config.alerts.maintenanceWindows = parseWindows('America/New_York 02:45 30');
    config.alerts.maintenanceDeadlineMs = 300_000;
    config.alerts.baselinePath = '';
    resetBaseline();
    reset();
  });

  afterEach(() => {
    config.alerts.maintenanceWindows = originalWindows;
    config.alerts.maintenanceDeadlineMs = originalDeadline;
    reset();
  });

  async function appWith(client: never, retryMs = 20) {
    const express = (await import('express')).default;
    const { createAlertHandler } = await import('./alert.js');
    const app = express();
    app.use(express.json());
    app.post('/v1/alert', createAlertHandler(client, undefined, retryMs));
    return app;
  }
  const post = (app: Awaited<ReturnType<typeof appWith>>, body: unknown) =>
    request(app).post('/v1/alert').set('authorization', `Bearer ${TOKEN}`).send(body as object);

  it('holds and releases without touching Discord', async () => {
    const client = { users: { fetch: vi.fn().mockRejectedValue(new Error('discord down')) } } as never;
    const app = await appWith(client);
    expect((await post(app, inWindow(0, 'vault')).expect(200)).body.action).toBe('held');
    expect((await post(app, inWindow(1, 'vault')).expect(200)).body.action).toBe('released');
    expect(heldCount()).toBe(0);
  });

  it('keeps the hold and retries when the DM fails at the deadline', async () => {
    config.alerts.maintenanceDeadlineMs = 10;
    const d = fakeDiscord();
    let fail = true;
    const client = {
      users: {
        fetch: vi.fn(async () => {
          if (fail) throw new Error('discord down');
          return (await (d.client as { users: { fetch: () => Promise<unknown> } }).users.fetch()) as never;
        }),
      },
    } as never;
    const app = await appWith(client);
    await post(app, inWindow(0, 'vault')).expect(200);
    await new Promise((r) => setTimeout(r, 60));
    expect(heldCount()).toBe(1);
    expect(d.send).not.toHaveBeenCalled();

    fail = false;
    await new Promise((r) => setTimeout(r, 80));
    expect(heldCount()).toBe(0);
    expect(d.send).toHaveBeenCalledTimes(1);
  });

  it('waits for the client to log in before sending a restored hold', async () => {
    const { addHold } = await import('../alertStore.js');
    addHold({ monitor: 'plane', since: Date.now() - 600_000, deadlineAt: Date.now() - 1000, window: 'w', detail: 'timeout' });
    const d = fakeDiscord();
    let ready = false;
    const client = Object.assign(d.client as object, { isReady: () => ready }) as never;
    await appWith(client);
    await new Promise((r) => setTimeout(r, 60));
    expect(d.send).not.toHaveBeenCalled();
    expect(heldCount()).toBe(1);

    ready = true;
    await new Promise((r) => setTimeout(r, 60));
    expect(d.send).toHaveBeenCalledTimes(1);
    expect(heldCount()).toBe(0);
  });

  /** A client whose first user fetch waits on a gate, so a test can act while the send is in flight. */
  function gatedClient(d: ReturnType<typeof fakeDiscord>) {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const client = {
      users: {
        fetch: vi.fn(async () => {
          await gate;
          return (await (d.client as { users: { fetch: () => Promise<unknown> } }).users.fetch()) as never;
        }),
      },
    } as never;
    return { client, release };
  }

  it('makes an UP that lands during the deadline send wait, then edits the DOWN message', async () => {
    config.alerts.maintenanceDeadlineMs = 10;
    const d = fakeDiscord();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    d.send.mockImplementationOnce((async () => {
      await gate;
      return { id: 'msg-1' };
    }) as never);
    const app = await appWith(d.client);
    await post(app, inWindow(0, 'vault')).expect(200);
    await new Promise((r) => setTimeout(r, 40)); // the deadline fires; dm.send is waiting
    const up = post(app, inWindow(1, 'vault')).then((r) => r);
    await new Promise((r) => setTimeout(r, 20));
    release();
    expect((await up).body.action).toBe('edited');
    expect(d.send).toHaveBeenCalledTimes(1); // the DOWN message
    expect(d.edit).toHaveBeenCalledTimes(1); // edited to recovered
    expect(JSON.stringify(d.edit.mock.calls[0])).toContain('recovered');
    expect(heldCount()).toBe(0);
    expect(activeBatches()).toHaveLength(0);
  });

  it('answers a repeated DOWN with held while the deadline DM is in flight', async () => {
    config.alerts.maintenanceDeadlineMs = 10;
    const d = fakeDiscord();
    const { client, release } = gatedClient(d);
    const app = await appWith(client);
    await post(app, inWindow(0, 'vault')).expect(200);
    await new Promise((r) => setTimeout(r, 40));
    const again = await post(app, inWindow(0, 'vault')).expect(200);
    expect(again.body.action).toBe('held');
    release();
    await new Promise((r) => setTimeout(r, 60));
    expect(d.send).toHaveBeenCalledTimes(1);
  });

  it('sends one recovered message for an over-deadline outage that recovers while Discord is down', async () => {
    config.alerts.maintenanceDeadlineMs = 10;
    const d = fakeDiscord();
    let down = true;
    const client = {
      users: {
        fetch: vi.fn(async () => {
          if (down) throw new Error('discord down');
          return (await (d.client as { users: { fetch: () => Promise<unknown> } }).users.fetch()) as never;
        }),
      },
    } as never;
    const app = await appWith(client, 30);
    await post(app, inWindow(0, 'vault')).expect(200);
    await new Promise((r) => setTimeout(r, 50));
    const up = await post(app, inWindow(1, 'vault')).expect(200);
    expect(up.body.action).toBe('recovered_late');
    expect(heldCount()).toBe(1);

    down = false;
    await new Promise((r) => setTimeout(r, 100));
    expect(d.send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(d.send.mock.calls[0])).toContain('recovered after');
    expect(d.edit).not.toHaveBeenCalled();
    expect(heldCount()).toBe(0);
    expect(activeBatches()).toHaveLength(0);
  });

  it('undoes the batch entry and restores the hold when the deadline send fails', async () => {
    config.alerts.maintenanceDeadlineMs = 10;
    const d = fakeDiscord();
    d.send.mockRejectedValueOnce(new Error('discord 500'));
    const app = await appWith(d.client, 150);
    await post(app, inWindow(0, 'vault')).expect(200);
    await new Promise((r) => setTimeout(r, 50)); // first attempt fails
    expect(activeBatches()).toHaveLength(0);

    // The next in-window DOWN is held again, not swallowed by a batch with no message.
    const again = await post(app, inWindow(0, 'vault')).expect(200);
    expect(again.body.action).toBe('held');
    await new Promise((r) => setTimeout(r, 250)); // the retry succeeds
    expect(d.send).toHaveBeenCalledTimes(2); // the failed attempt, then the retry
    expect(heldCount()).toBe(0);
  });

  it('does not train the baseline from a recovery after the deadline', async () => {
    const { addHold } = await import('../alertStore.js');
    const { stats } = await import('../baseline.js');
    addHold({ monitor: 'plane', since: Date.now() - 600_000, deadlineAt: Date.now() - 1000, window: 'w', detail: 'x' });
    const client = { isReady: () => false } as never; // keeps the hold from expiring first
    const app = await appWith(client, 60_000);
    await post(app, inWindow(1, 'plane')).expect(200);
    expect(stats('plane')).toBeNull();
  });

  it('answers a repeated DOWN with held while dm.send itself is in flight', async () => {
    config.alerts.maintenanceDeadlineMs = 10;
    const d = fakeDiscord();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    d.send.mockImplementationOnce((async () => {
      await gate;
      return { id: 'msg-1' };
    }) as never);
    const app = await appWith(d.client);
    await post(app, inWindow(0, 'vault')).expect(200);
    await new Promise((r) => setTimeout(r, 40)); // the deadline fires; dm.send is waiting
    const again = await post(app, inWindow(0, 'vault')).expect(200);
    expect(again.body.action).toBe('held');
    release();
    await new Promise((r) => setTimeout(r, 40));
    expect(d.send).toHaveBeenCalledTimes(1);
  });

  it('does not close an incident whose monitor went down again after a late UP', async () => {
    config.alerts.maintenanceDeadlineMs = 10;
    const d = fakeDiscord();
    let down = true;
    const client = {
      users: {
        fetch: vi.fn(async () => {
          if (down) throw new Error('discord down');
          return (await (d.client as { users: { fetch: () => Promise<unknown> } }).users.fetch()) as never;
        }),
      },
    } as never;
    const app = await appWith(client, 30);
    await post(app, inWindow(0, 'vault')).expect(200);
    await new Promise((r) => setTimeout(r, 50));
    await post(app, inWindow(1, 'vault')).expect(200); // late UP
    const again = await post(app, inWindow(0, 'vault')).expect(200); // down again
    expect(again.body.action).toBe('held');

    down = false;
    await new Promise((r) => setTimeout(r, 100));
    expect(d.send).toHaveBeenCalledTimes(1); // the DOWN message
    expect(d.edit).not.toHaveBeenCalled(); // never edited to recovered
    expect(heldCount()).toBe(0);
  });

  it('retries the recovered message when its send fails, and never sends a DOWN', async () => {
    config.alerts.maintenanceDeadlineMs = 10;
    const d = fakeDiscord();
    let down = true;
    const client = {
      users: {
        fetch: vi.fn(async () => {
          if (down) throw new Error('discord down');
          return (await (d.client as { users: { fetch: () => Promise<unknown> } }).users.fetch()) as never;
        }),
      },
    } as never;
    d.send.mockRejectedValueOnce(new Error('send failed'));
    const app = await appWith(client, 30);
    await post(app, inWindow(0, 'vault')).expect(200);
    await new Promise((r) => setTimeout(r, 50));
    await post(app, inWindow(1, 'vault')).expect(200);
    down = false;
    await new Promise((r) => setTimeout(r, 200));

    expect(d.send).toHaveBeenCalledTimes(2); // the failed attempt, then the retry
    expect(JSON.stringify(d.send.mock.calls[1])).toContain('recovered after');
    expect(heldCount()).toBe(0);
  });

  it('announces a second outage that starts while the first deadline DM is in flight as the same message', async () => {
    config.alerts.maintenanceDeadlineMs = 10;
    const d = fakeDiscord();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    d.send.mockImplementationOnce((async () => {
      await gate;
      return { id: 'msg-1' };
    }) as never);
    const app = await appWith(d.client);
    await post(app, inWindow(0, 'vault')).expect(200);
    await new Promise((r) => setTimeout(r, 40));
    expect(heldCount()).toBe(1);
    expect((await post(app, inWindow(0, 'vault')).expect(200)).body.action).toBe('held');
    release();
    await new Promise((r) => setTimeout(r, 40));
    expect(heldCount()).toBe(0);
    expect(d.send).toHaveBeenCalledTimes(1);
    // The red message stands, and a later DOWN edits it rather than posting again.
    expect((await post(app, inWindow(0, 'vault')).expect(200)).body.action).toBe('edited');
  });

  it('reports how long the monitor has been down, not zero', async () => {
    const { addHold } = await import('../alertStore.js');
    addHold({ monitor: 'plane', since: Date.now() - 600_000, deadlineAt: Date.now() - 1000, window: 'w', detail: 'timeout' });
    const d = fakeDiscord();
    await appWith(d.client);
    await new Promise((r) => setTimeout(r, 50));
    expect(JSON.stringify(d.send.mock.calls[0])).toContain('down for 10m');
  });
});

describe('triage hint (PET-964)', () => {
  const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function appWithTriager(client: never, triager: import('../triage.js').Triager | null) {
    const express = (await import('express')).default;
    const { createAlertHandler } = await import('./alert.js');
    const app = express();
    app.use(express.json());
    app.post('/v1/alert', createAlertHandler(client, undefined, 20, triager));
    return app;
  }
  const post = (app: Awaited<ReturnType<typeof appWithTriager>>, body: unknown) =>
    request(app).post('/v1/alert').set('authorization', `Bearer ${TOKEN}`).send(body as object);
  const act = async () => ({ act: true, why: 'port closed', step: 'restart the unit' });

  it('sends the DM at once and edits the hint in after the model answers', async () => {
    const d = fakeDiscord();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const app = await appWithTriager(d.client, async () => { await gate; return act(); });
    await post(app, downPayload('vault')).expect(200);
    expect(d.send).toHaveBeenCalledTimes(1);
    expect(d.edit).not.toHaveBeenCalled();
    release();
    await nap(30);
    expect(d.edit).toHaveBeenCalledTimes(1);
    const embed = (d.edit.mock.calls[0]![0] as { embeds: { data: { description: string } }[] }).embeds[0]!;
    expect(embed.data.description).toContain('Suggested by the local model');
    expect(embed.data.description).toContain('restart the unit');
  });

  describe('restart card (PET-1069)', () => {
    const SAVED = { ...config.labAction };
    afterEach(() => Object.assign(config.labAction, SAVED));
    const rowsOf = (call: unknown[]) => (call[0] as { components?: unknown[] }).components;
    const offered = async () => ({ ...(await act()), restartVmid: 222 });

    it('adds one Confirm row when the reads name a running guest on the restart list, and says what Confirm does', async () => {
      Object.assign(config.labAction, { appId: '1', installationId: '2', keyPath: '/k', restartVmids: [222] });
      const d = fakeDiscord();
      const app = await appWithTriager(d.client, offered);
      await post(app, downPayload('bazarr')).expect(200);
      await nap(30);
      expect(d.edit).toHaveBeenCalledTimes(1);
      expect(rowsOf(d.edit.mock.calls[0]!)).toHaveLength(1);
      const embed = (d.edit.mock.calls[0]![0] as { embeds: { data: { description: string } }[] }).embeds[0]!;
      expect(embed.data.description).toContain('restart of guest 222');
      expect(embed.data.description).toContain('lab-write');
    });
    it('adds no row with no token, for a guest off the list, or when the alert says no action', async () => {
      const cases: Array<[string, Partial<typeof config.labAction>, () => Promise<{ act: boolean; why: string; step: string; restartVmid: number }>]> = [
        ['no token', { appId: '', restartVmids: [222] }, offered],
        ['off the list', { appId: '1', installationId: '2', keyPath: '/k', restartVmids: [236] }, offered],
        ['no action', { appId: '1', installationId: '2', keyPath: '/k', restartVmids: [222] }, async () => ({ act: false, why: 'blip', step: '', restartVmid: 222 })],
      ];
      for (const [, cfg, t] of cases) {
        reset();
        Object.assign(config.labAction, SAVED, cfg);
        const d = fakeDiscord();
        const app = await appWithTriager(d.client, t);
        await post(app, downPayload('bazarr')).expect(200);
        await nap(30);
        for (const c of d.edit.mock.calls) expect(rowsOf(c)).toEqual([]);
        expect(d.send.mock.calls.every((c) => !((c as unknown[])[0] as { components?: unknown[] }).components?.length)).toBe(true);
      }
    });
    it('invites Confirm only for the guest the row holds when two listed guests are down together', async () => {
      Object.assign(config.labAction, { appId: '1', installationId: '2', keyPath: '/k', restartVmids: [222, 236] });
      const d = fakeDiscord();
      const app = await appWithTriager(d.client, async ({ monitor }: { monitor: string }) => ({ ...(await act()), restartVmid: monitor === 'bazarr' ? 222 : 236 }));
      await post(app, downPayload('bazarr')).expect(200);
      await nap(30);
      await post(app, downPayload('plex')).expect(200);
      await nap(30);
      const text = (call: unknown[]) => (call[0] as { embeds: { data: { description: string } }[] }).embeds[0]!.data.description;
      const last = text(d.edit.mock.calls.at(-1)!);
      expect(last).toContain('restart of guest 222');
      expect(last).not.toContain('restart of guest 236');
      expect(rowsOf(d.edit.mock.calls.at(-1)!)).toHaveLength(1);
    });
    it('removes the first guest\'s invitation when its card is used, before a second guest gets a card', async () => {
      Object.assign(config.labAction, { appId: '1', installationId: '2', keyPath: '/k', restartVmids: [222, 236] });
      const { mediaPending } = await import('../../media/actions.js');
      const d = fakeDiscord();
      const app = await appWithTriager(d.client, async ({ monitor }: { monitor: string }) => ({ ...(await act()), restartVmid: monitor === 'bazarr' ? 222 : 236 }));
      await post(app, downPayload('bazarr')).expect(200);
      await nap(30);
      const text = (call: unknown[]) => (call[0] as { embeds: { data: { description: string } }[] }).embeds[0]!.data.description;
      expect(text(d.edit.mock.calls.at(-1)!)).toContain('restart of guest 222');
      // The first card is used or cancelled: its proposal leaves the store while the monitor stays down.
      const row = (d.edit.mock.calls.at(-1)![0] as { components: { toJSON(): { components: { custom_id: string }[] } }[] }).components[0]!.toJSON();
      expect(mediaPending.take(row.components[0]!.custom_id.split(':')[2]!)).toBeDefined();
      await post(app, downPayload('plex')).expect(200);
      await nap(30);
      const last = text(d.edit.mock.calls.at(-1)!);
      expect(last).toContain('restart of guest 236');
      expect(last).not.toContain('restart of guest 222');
    });
    it('names the guest on the Confirm button, so the target survives a message that drops its hints', async () => {
      Object.assign(config.labAction, { appId: '1', installationId: '2', keyPath: '/k', restartVmids: [222] });
      const d = fakeDiscord();
      const app = await appWithTriager(d.client, offered);
      await post(app, downPayload('bazarr')).expect(200);
      await nap(30);
      const row = (d.edit.mock.calls.at(-1)![0] as { components: { toJSON(): { components: { label: string }[] } }[] }).components[0]!.toJSON();
      expect(row.components.map((c) => c.label)).toEqual(['Confirm: restart guest 222', 'Cancel']);
    });
    it('removes an invitation restored from disk after a restart, before it offers another guest', async () => {
      Object.assign(config.labAction, { appId: '1', installationId: '2', keyPath: '/k', restartVmids: [222, 236] });
      const { mediaPending } = await import('../../media/actions.js');
      const { setNote } = await import('../alertStore.js');
      const d = fakeDiscord();
      const app = await appWithTriager(d.client, async ({ monitor }: { monitor: string }) => ({ ...(await act()), restartVmid: monitor === 'bazarr' ? 222 : 236 }));
      await post(app, downPayload('bazarr')).expect(200);
      await nap(30);
      const text = (call: unknown[]) => (call[0] as { embeds: { data: { description: string } }[] }).embeds[0]!.data.description;
      const row = (d.edit.mock.calls.at(-1)![0] as { components: { toJSON(): { components: { custom_id: string }[] } }[] }).components[0]!.toJSON();
      // A restart of Reflex: the card and its proposal are gone, and the note with its invitation came back from disk.
      mediaPending.take(row.components[0]!.custom_id.split(':')[2]!);
      const batch = activeBatches()[0]!;
      setNote(batch.id, 'bazarr', `${batch.monitors.bazarr!.note ?? ''}\nTap Confirm to start a restart of guest 222. You then approve it on GitHub (lab-write), and it runs only while this monitor stays down.`);
      await post(app, downPayload('plex')).expect(200);
      await nap(30);
      const last = text(d.edit.mock.calls.at(-1)!);
      expect(last).toContain('restart of guest 236');
      expect(last).not.toContain('restart of guest 222');
    });
    it('drops the row when the monitor that earned it recovers while another is still down', async () => {
      Object.assign(config.labAction, { appId: '1', installationId: '2', keyPath: '/k', restartVmids: [222] });
      const d = fakeDiscord();
      const app = await appWithTriager(d.client, async ({ monitor }: { monitor: string }) => (monitor === 'bazarr' ? offered() : act()));
      await post(app, downPayload('bazarr')).expect(200);
      await nap(30);
      expect(rowsOf(d.edit.mock.calls[0]!)).toHaveLength(1);
      await post(app, downPayload('vault')).expect(200);
      await nap(30);
      await post(app, upPayload('bazarr')).expect(200);
      await nap(30);
      expect(rowsOf(d.edit.mock.calls.at(-1)!)).toEqual([]);
    });
    it('expires the card when its message could not be edited, so an old button cannot run it', async () => {
      Object.assign(config.labAction, { appId: '1', installationId: '2', keyPath: '/k', restartVmids: [222] });
      const { mediaPending } = await import('../../media/actions.js');
      const before = mediaPending.size;
      const d = fakeDiscord();
      const app = await appWithTriager(d.client, offered);
      await post(app, downPayload('bazarr')).expect(200);
      await nap(30);
      expect(mediaPending.size).toBe(before + 1);
      d.messages.fetch.mockRejectedValue(new Error('Unknown Message'));
      await post(app, downPayload('vault')).expect(200);
      await nap(30);
      expect(mediaPending.size).toBe(before);
    });
    it('removes the row when the incident recovers', async () => {
      Object.assign(config.labAction, { appId: '1', installationId: '2', keyPath: '/k', restartVmids: [222] });
      const d = fakeDiscord();
      const app = await appWithTriager(d.client, offered);
      await post(app, downPayload('bazarr')).expect(200);
      await nap(30);
      await post(app, upPayload('bazarr')).expect(200);
      await nap(30);
      const last = d.edit.mock.calls.at(-1)!;
      expect(d.edit.mock.calls.length).toBeGreaterThan(1);
      expect(rowsOf(last)).toEqual([]);
    });
  });

  it('adds no hint when the model says no action, or fails', async () => {
    const d = fakeDiscord();
    const app = await appWithTriager(d.client, async () => ({ act: false, why: 'blip', step: '' }));
    await post(app, downPayload('a')).expect(200);
    reset();
    const d2 = fakeDiscord();
    const app2 = await appWithTriager(d2.client, async () => { throw new Error('model down'); });
    await post(app2, downPayload('b')).expect(200);
    await nap(30);
    expect(d.edit).not.toHaveBeenCalled();
    expect(d2.edit).not.toHaveBeenCalled();
    expect(d2.send).toHaveBeenCalledTimes(1);
  });

  it('asks the model once per monitor per incident, also after no action or a failure', async () => {
    for (const answer of [async () => ({ act: false, why: 'blip', step: '' }), async () => { throw new Error('model down'); }]) {
      reset();
      const d = fakeDiscord();
      let calls = 0;
      const app = await appWithTriager(d.client, async () => { calls++; return answer(); });
      await post(app, downPayload('vault')).expect(200);
      await nap(30);
      await post(app, downPayload('vault')).expect(200);
      await post(app, downPayload('vault')).expect(200);
      await nap(30);
      expect(calls).toBe(1);
    }
  });

  it('asks again after the limiter skipped the call, after a failed edit, and after a recovery in the same message', async () => {
    const { TRIAGE_BUSY } = await import('../triage.js');
    // The limiter skipped the first call: the model was never asked, so the next heartbeat asks.
    let d = fakeDiscord();
    let calls = 0;
    let app = await appWithTriager(d.client, async () => (++calls === 1 ? TRIAGE_BUSY : act()));
    await post(app, downPayload('vault')).expect(200);
    await nap(30);
    await post(app, downPayload('vault')).expect(200);
    await nap(30);
    expect(calls).toBe(2);
    expect(JSON.stringify(d.edit.mock.calls.at(-1))).toContain('restart the unit');

    // The edit that would show the hint failed: the next heartbeat asks again.
    reset();
    d = fakeDiscord();
    calls = 0;
    d.messages.fetch.mockRejectedValueOnce(new Error('discord 500'));
    app = await appWithTriager(d.client, async () => { calls++; return act(); });
    await post(app, downPayload('vault')).expect(200);
    await nap(30);
    await post(app, downPayload('vault')).expect(200);
    await nap(30);
    expect(calls).toBe(2);

    // DOWN, UP, DOWN inside one message is a second outage, and it gets its own call.
    reset();
    d = fakeDiscord();
    calls = 0;
    app = await appWithTriager(d.client, async () => { calls++; return { act: false, why: 'blip', step: '' }; });
    await post(app, downPayload('vault')).expect(200);
    await nap(30);
    await post(app, upPayload('vault')).expect(200);
    await nap(5);
    await post(app, downPayload('vault')).expect(200);
    await nap(30);
    expect(calls).toBe(2);
  });

  it('adds no hint once the monitor has recovered', async () => {
    const d = fakeDiscord();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const app = await appWithTriager(d.client, async () => { await gate; return act(); });
    await post(app, downPayload('vault')).expect(200);
    await post(app, upPayload('vault')).expect(200);
    const editsBefore = d.edit.mock.calls.length;
    release();
    await nap(30);
    expect(d.edit.mock.calls.length).toBe(editsBefore);
  });

  it('keeps every embed under the Discord limit when many monitors have hints', async () => {
    const d = fakeDiscord();
    const long = async () => ({ act: true, why: 'w'.repeat(190), step: 's'.repeat(190) });
    const app = await appWithTriager(d.client, long);
    for (let i = 0; i < 25; i++) await post(app, downPayload(`monitor-number-${i}`)).expect(200);
    await nap(80);
    const sizes = [...d.send.mock.calls, ...d.edit.mock.calls].map((c) => ((c as unknown[])[0] as { embeds: { data: { description?: string } }[] }).embeds[0]!.data.description?.length ?? 0);
    expect(sizes.length).toBeGreaterThan(1);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(4000);
  });

  it('asks the model once for repeated DOWNs of one monitor while the first call runs', async () => {
    const d = fakeDiscord();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const calls = vi.fn(async () => { await gate; return act(); });
    const app = await appWithTriager(d.client, calls);
    await post(app, downPayload('vault')).expect(200);
    await post(app, downPayload('vault')).expect(200);
    await post(app, downPayload('vault')).expect(200);
    release();
    await nap(30);
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it('does not run a model when no triager is set', async () => {
    const d = fakeDiscord();
    const app = await appWithTriager(d.client, null);
    await post(app, downPayload('vault')).expect(200);
    await nap(20);
    expect(d.edit).not.toHaveBeenCalled();
  });
});

describe('alert ID (observability)', () => {
  it('shows one AL- ID in the footer, logs it after the DM, and keeps it on the recovery edit', async () => {
    const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'alertid-'));
    const saved = config.alerts.logPath;
    config.alerts.logPath = join(dir, 'alert-events.jsonl');
    try {
      const { client, send, edit } = fakeDiscord();
      const app = createApp(client);
      const post = (body: object) => request(app).post('/v1/alert').set('authorization', `Bearer ${TOKEN}`).set('x-request-id', 'kuma-req-0001').send(body).expect(200);
      await post(downPayload('vault', 'connect refused token=abc999'));
      const footer = (send.mock.calls[0] as unknown as [{ embeds: { data: { footer: { text: string } } }[] }])[0].embeds[0]!.data.footer.text;
      expect(footer).toMatch(/^AL-[0-9A-HJKMNP-TV-Z]{5}$/);
      await post(upPayload('vault'));
      expect(edit).toHaveBeenCalled();
      const lines = readFileSync(config.alerts.logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(lines.map((l) => l.kind)).toEqual(['down', 'up']);
      expect(lines.every((l) => l.id === footer && l.requestId === 'kuma-req-0001')).toBe(true);
      expect(JSON.stringify(lines)).not.toContain('abc999');
    } finally {
      config.alerts.logPath = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('last changes on a DOWN (PET-1093)', () => {
  async function appWithChanges(client: never, changes: import('../../changes/recent.js').RecentChanges | null) {
    const express = (await import('express')).default;
    const { createAlertHandler } = await import('./alert.js');
    const app = express();
    app.use(express.json());
    app.post('/v1/alert', createAlertHandler(client, undefined, 20, null, changes));
    return app;
  }
  const post = (app: Awaited<ReturnType<typeof appWithChanges>>, body: unknown) =>
    request(app).post('/v1/alert').set('authorization', `Bearer ${TOKEN}`).send(body as object);
  const fields = (send: { mock: { calls: unknown[][] } }) => ((send.mock.calls[0]![0] as { embeds: { data: { fields?: { name: string; value: string }[] } }[] }).embeds[0]!.data.fields ?? []);

  it('adds the last changes to a DOWN after reading them', async () => {
    const d = fakeDiscord();
    const changes = { refresh: vi.fn().mockResolvedValue(undefined), get: () => '2h ago · CHG-0003 reflex#1 · A title' };
    await post(await appWithChanges(d.client, changes), downPayload('vault')).expect(200);
    expect(changes.refresh).toHaveBeenCalled();
    expect(fields(d.send)).toEqual([{ name: 'Last 3 changes', value: '2h ago · CHG-0003 reflex#1 · A title' }]);
  });
  it('sends the DM as before when there is no feed or it is empty', async () => {
    const a = fakeDiscord();
    await post(await appWithChanges(a.client, null), downPayload('vault')).expect(200);
    expect(fields(a.send)).toEqual([]);
    reset();
    const b = fakeDiscord();
    await post(await appWithChanges(b.client, { refresh: async () => {}, get: () => '' }), downPayload('vault')).expect(200);
    expect(fields(b.send)).toEqual([]);
  });
});

describe('hint and change flags in the alert log (PET-1093)', () => {
  const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function run(
    triager: import('../triage.js').Triager | null,
    changes: import('../../changes/recent.js').RecentChanges | null,
    script?: (post: (body: unknown) => Promise<unknown>) => Promise<void>,
  ) {
    reset();
    const express = (await import('express')).default;
    const { createAlertHandler } = await import('./alert.js');
    const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'alertlog-'));
    const saved = config.alerts.logPath;
    config.alerts.logPath = join(dir, 'alert-events.jsonl');
    try {
      const d = fakeDiscord();
      const app = express();
      app.use(express.json());
      app.post('/v1/alert', createAlertHandler(d.client, undefined, 20, triager, changes));
      const send = (body: unknown) => request(app).post('/v1/alert').set('authorization', `Bearer ${TOKEN}`).send(body as object).expect(200);
      if (script) await script(send);
      else await send(downPayload('vault', 'probe-secret-text'));
      await nap(40);
      const raw = readFileSync(config.alerts.logPath, 'utf8');
      return { raw, lines: raw.trim().split('\n').map((l) => JSON.parse(l)) };
    } finally {
      config.alerts.logPath = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const three = '2h ago · CHG-0003 reflex#1 · SECRET-TITLE-ONE\n3h ago · CHG-0002 reflex#2 · two\n4h ago · CHG-0001 reflex#3 · three';

  it('stores hint true, hintBy and changes 3 once the hint is applied, and no text', async () => {
    const { raw, lines } = await run(async () => ({ act: true, why: 'WHY-TEXT', step: 'STEP-TEXT' }), { refresh: async () => {}, get: () => three });
    const last = lines.at(-1);
    expect(last).toMatchObject({ kind: 'down', hint: true, hintBy: 'local', changes: 3 });
    expect(lines[0]).toMatchObject({ kind: 'down', hint: false, changes: 3 });
    expect(raw).not.toContain('STEP-TEXT');
    expect(raw).not.toContain('WHY-TEXT');
    expect(raw).not.toContain('SECRET-TITLE-ONE');
  });
  it('stores the hosted and reads kinds', async () => {
    const hosted = await run(async () => ({ act: true, why: 'w', step: 's', by: 'hosted' as const }), null);
    expect(hosted.lines.at(-1)).toMatchObject({ hint: true, hintBy: 'hosted', changes: 0 });
    const reads = await run(async () => ({ act: true, why: 'w', step: 's', by: 'reads' as const }), null);
    expect(reads.lines.at(-1)).toMatchObject({ hint: true, hintBy: 'reads' });
  });
  it('logs hint false when the hinted monitor recovered and another stays down', async () => {
    const triager = async (i: { monitor?: string; name?: string }) =>
      JSON.stringify(i).includes('alpha') ? { act: true, why: 'w', step: 's' } : { act: false, why: 'blip', step: '' };
    const { lines } = await run(triager as never, null, async (send) => {
      await send(downPayload('alpha'));
      await send(downPayload('beta'));
      await nap(40);
      await send(upPayload('alpha'));
      await nap(40);
    });
    const downs = lines.filter((l) => l.kind === 'down');
    expect(downs.some((l) => l.hint === true)).toBe(true);
    expect(downs.at(-1)).toMatchObject({ kind: 'down', hint: false });
    expect(downs.at(-1)).not.toHaveProperty('hintBy');
  });
  it('logs hint false when the embed budget drops the local hints', async () => {
    const long = async () => ({ act: true, why: 'w'.repeat(190), step: 's'.repeat(190) });
    const { lines } = await run(long, null, async (send) => {
      for (let i = 0; i < 25; i++) await send(downPayload(`monitor-number-${i}`));
      await nap(80);
    });
    const last = lines.filter((l) => l.kind === 'down').at(-1);
    expect(last).toMatchObject({ hint: false });
    expect(last).not.toHaveProperty('hintBy');
  });
  it('stores false and 0 for a DOWN with neither', async () => {
    const { lines } = await run(null, null);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: 'down', hint: false, changes: 0 });
    expect(lines[0]).not.toHaveProperty('hintBy');
  });
  it('logs the embed that was sent when an UP lands during a slow hint edit', async () => {
    reset();
    const express = (await import('express')).default;
    const { createAlertHandler } = await import('./alert.js');
    const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'alertlog-'));
    const saved = config.alerts.logPath;
    config.alerts.logPath = join(dir, 'alert-events.jsonl');
    try {
      const d = fakeDiscord();
      let release!: () => void;
      d.edit.mockImplementationOnce(() => new Promise<void>((r) => { release = r; }));
      const triager = (async () => ({ act: true, why: 'w', step: 's' })) as never;
      const app = express();
      app.use(express.json());
      app.post('/v1/alert', createAlertHandler(d.client, undefined, 20, triager, null));
      const send = (body: unknown) => request(app).post('/v1/alert').set('authorization', `Bearer ${TOKEN}`).send(body as object);
      await send(downPayload('vault')).expect(200);
      await nap(40);
      expect(d.edit).toHaveBeenCalledTimes(1);
      const up = send(upPayload('vault')).then(() => undefined);
      await nap(20);
      release();
      await up;
      await nap(40);
      const lines = readFileSync(config.alerts.logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      // The hint edit showed DOWN with a hint, so its line says so; the recovery follows as its own line.
      expect(lines.map((l) => l.kind)).toEqual(['down', 'down', 'up']);
      expect(lines[1]).toMatchObject({ kind: 'down', hint: true, hintBy: 'local' });
    } finally {
      config.alerts.logPath = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

import { describe, it, expect, beforeEach } from 'bun:test';
import { reconcileOnce } from './reconcile.js';
import { reset, recordDown, addHold } from './alertStore.js';
import type { MonitorState } from '../lab/tools/kuma.js';

const mon = (name: string, status: string): MonitorState => ({
  id: 1, name, group: '', status, since: '2026-12-21 03:00:00', lastBeat: null, message: 'ECONNREFUSED', pingMs: null, uptime24h: null,
});
const cfg = { baseUrl: 'http://kuma', slug: 's' };

beforeEach(() => reset());

describe('reconcileOnce (PET-1068)', () => {
  it('replays a DOWN with no open incident', async () => {
    const posts: { heartbeat: { status: number } }[] = [];
    const s = await reconcileOnce(cfg, { read: async () => [mon('vault', 'down'), mon('plex', 'up')], post: async (b) => void posts.push(b as (typeof posts)[number]) });
    expect(s).toMatchObject({ read: 2, down: 1, replayedDown: ['vault'], replayedUp: [], failed: 0 });
    expect(posts).toHaveLength(1);
    expect(posts[0]!.heartbeat.status).toBe(0);
  });

  it('skips a DOWN that already has an incident, and replays a lost UP', async () => {
    recordDown('vault');
    recordDown('plane');
    const posts: { heartbeat: { status: number } }[] = [];
    const s = await reconcileOnce(cfg, { read: async () => [mon('vault', 'down'), mon('plane', 'up')], post: async (b) => void posts.push(b as (typeof posts)[number]) });
    expect(s.replayedDown).toEqual([]);
    expect(s.replayedUp).toEqual(['plane']);
    expect(posts[0]!.heartbeat.status).toBe(1);
  });

  // The nightly backup restarts Reflex, so the UP that ends a held DOWN can arrive at a closed port.
  it('replays a lost UP for a held DOWN, so the deadline does not report a service that is up', async () => {
    addHold({ monitor: 'vault', since: 1, deadlineAt: 2, window: 'w', detail: 'd' });
    addHold({ monitor: 'plane', since: 1, deadlineAt: 2, window: 'w', detail: 'd' });
    const posts: { heartbeat: { status: number }; monitor: { name: string } }[] = [];
    const s = await reconcileOnce(cfg, { read: async () => [mon('vault', 'up'), mon('plane', 'down')], post: async (b) => void posts.push(b as (typeof posts)[number]) });
    expect(s.replayedUp).toEqual(['vault']);
    expect(s.replayedDown).toEqual([]);
    expect(posts.map((p) => [p.monitor.name, p.heartbeat.status])).toEqual([['vault', 1]]);
  });

  it('counts a failed post and lets a failed read throw', async () => {
    const s = await reconcileOnce(cfg, { read: async () => [mon('vault', 'down')], post: async () => { throw new Error('502'); } });
    expect(s.failed).toBe(1);
    await expect(reconcileOnce(cfg, { read: async () => { throw new Error('no kuma'); }, post: async () => {} })).rejects.toThrow('no kuma');
  });
});

describe('reconcileOnce races (PET-1068)', () => {
  it('does not replay an UP for a hold that already recorded one', async () => {
    addHold({ monitor: 'vault', since: 1, deadlineAt: 2, window: 'w', detail: 'd', upAt: 3 });
    const posts: unknown[] = [];
    await reconcileOnce(cfg, { read: async () => [mon('vault', 'up')], post: async (b) => void posts.push(b) });
    expect(posts).toHaveLength(0);
  });

  it('does not release a hold that started after the Kuma read', async () => {
    const posts: unknown[] = [];
    await reconcileOnce(cfg, {
      read: async () => {
        const m = [mon('vault', 'up')];
        await Bun.sleep(5);
        addHold({ monitor: 'vault', since: Date.now(), deadlineAt: Date.now() + 1000, window: 'w', detail: 'd' });
        return m;
      },
      post: async (b) => void posts.push(b),
    });
    expect(posts).toHaveLength(0);
  });

  it('skips a DOWN whose incident opened during the sweep', async () => {
    const posts: unknown[] = [];
    const s = await reconcileOnce(cfg, {
      read: async () => {
        const m = [mon('vault', 'down')];
        recordDown('vault'); // a real webhook lands after the read
        return m;
      },
      post: async (b) => void posts.push(b),
    });
    expect(posts).toHaveLength(0);
    expect(s.replayedDown).toEqual([]);
  });
});

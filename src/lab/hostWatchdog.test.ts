import { describe, expect, it } from 'bun:test';
import { alertLogAnswers, evaluateHosts, parseHeartbeat, runHostWatchdog, watchdogStatePath, type AnswerSource, type WatchdogState } from './hostWatchdog.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const T0 = new Date('2026-12-21T12:00:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
const hb = (minAgo: number, now = T0) => new Date(now.getTime() - minAgo * 60_000);
const one = (heartbeat: Date | null, host = 'bella') => [{ host, heartbeat }];

describe('evaluateHosts', () => {
  it('leaves a fresh host alone', () => {
    const r = evaluateHosts({ hosts: one(hb(119)), now: T0, state: {}, answers: {} });
    expect(r.actions).toEqual([]);
    expect(r.summary).toEqual({ examined: 1, silent: 0, pinged: 0, noHeartbeat: 0, future: 0 });
  });

  it('pings once at 2h01 and records the outage', () => {
    const r = evaluateHosts({ hosts: one(hb(121)), now: T0, state: {}, answers: {} });
    expect(r.actions).toHaveLength(1);
    expect(r.actions[0]).toMatchObject({ host: 'bella', minutesSilent: 121, repeat: false });
    expect(r.nextState.bella).toMatchObject({ alertedForHeartbeat: hb(121).toISOString(), alertedAt: T0.toISOString(), snoozed: false });
  });

  it('does not repeat on the next run', () => {
    const first = evaluateHosts({ hosts: one(hb(121)), now: T0, state: {}, answers: {} });
    const second = evaluateHosts({ hosts: one(hb(131, at(10))), now: at(10), state: first.nextState, answers: {} });
    expect(second.actions).toEqual([]);
    expect(second.summary).toMatchObject({ silent: 1, pinged: 0 });
  });

  it('repeats after 12 more hours of the same silence', () => {
    const first = evaluateHosts({ hosts: one(hb(121)), now: T0, state: {}, answers: {} });
    const later = at(12 * 60);
    expect(evaluateHosts({ hosts: one(hb(121)), now: at(12 * 60 - 1), state: first.nextState, answers: {} }).actions).toEqual([]);
    const r = evaluateHosts({ hosts: one(hb(121)), now: later, state: first.nextState, answers: {} });
    expect(r.actions[0]).toMatchObject({ repeat: true });
    expect(r.nextState.bella!.alertedAt).toBe(later.toISOString());
  });

  it('holds a snooze until a newer heartbeat, then clears the record', () => {
    const state: WatchdogState = { bella: { alertedForHeartbeat: hb(121).toISOString(), alertedAt: T0.toISOString(), alertId: 'AL-1', snoozed: false } };
    const snooze = evaluateHosts({ hosts: one(hb(121)), now: at(5), state, answers: { bella: [{ action: 'snooze-bella', at: 'x' }] } });
    expect(snooze.nextState.bella!.snoozed).toBe(true);
    const day = evaluateHosts({ hosts: one(hb(121)), now: at(48 * 60), state: snooze.nextState, answers: {} });
    expect(day.actions).toEqual([]);
    // an answer for another host does not snooze this one
    const other = evaluateHosts({ hosts: one(hb(121)), now: at(5), state, answers: { bella: [{ action: 'snooze-otto', at: 'x' }] } });
    expect(other.nextState.bella!.snoozed).toBe(false);
    const back = evaluateHosts({ hosts: one(at(60)), now: at(70), state: snooze.nextState, answers: {} });
    expect(back.nextState.bella).toBeUndefined();
    expect(back.actions).toEqual([]);
  });

  it('a newer heartbeat clears the record, and a later silence pings again', () => {
    const state: WatchdogState = { bella: { alertedForHeartbeat: hb(121).toISOString(), alertedAt: T0.toISOString(), alertId: 'AL-1', snoozed: false } };
    const back = evaluateHosts({ hosts: one(at(1)), now: at(2), state, answers: {} });
    expect(back.nextState).toEqual({});
    const again = evaluateHosts({ hosts: one(at(1)), now: at(1 + 125), state: back.nextState, answers: {} });
    expect(again.actions).toHaveLength(1);
  });

  it('does not trust a heartbeat stamped in the future', () => {
    const r = evaluateHosts({ hosts: one(at(60)), now: T0, state: {}, answers: {} });
    expect(r.actions).toEqual([]);
    expect(r.summary.future).toBe(1);
    expect(r.summary.noHeartbeat).toBe(0);
  });

  it('counts a missing heartbeat and does not ping', () => {
    const r = evaluateHosts({ hosts: one(null), now: T0, state: {}, answers: {} });
    expect(r.actions).toEqual([]);
    expect(r.summary).toEqual({ examined: 1, silent: 0, pinged: 0, noHeartbeat: 1, future: 0 });
  });
});

describe('parseHeartbeat', () => {
  it('reads the one-line note and rejects anything else', () => {
    expect(parseHeartbeat('bella 2026-12-21T10:00:00Z tick ok\n')?.toISOString()).toBe('2026-12-21T10:00:00.000Z');
    expect(parseHeartbeat('bella yesterday tick ok')).toBeNull();
    expect(parseHeartbeat('bella 2026-99-99T99:00:00Z tick ok')).toBeNull();
    expect(parseHeartbeat('')).toBeNull();
  });
});

const cfg = { baseUrl: 'http://h:8530', tidyToken: 'tidytok', notifyUrl: 'http://127.0.0.1:3015/v1/notify', notifyToken: 'notifytok', statePath: '/unused' };
const noAnswers: AnswerSource = { answers: async () => [] };

function harness(notes: Record<string, string | number>, post: () => Response = () => new Response(JSON.stringify({ id: 'AL-AAAAA', outcome: 'posted' }), { status: 200 })) {
  const posts: Array<{ auth: string | null; body: { message: string } & Record<string, unknown> }> = [];
  const reads: string[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    if (url.includes('/v1/notes/lab/heartbeat-')) {
      reads.push(url);
      const v = notes[url.split('heartbeat-')[1]!];
      if (v === undefined || v === 404) return new Response('', { status: 404 });
      if (typeof v === 'number') return new Response('boom', { status: v });
      return new Response(v);
    }
    if (url.endsWith('/v1/post')) {
      posts.push({ auth: (init!.headers as Record<string, string>).authorization ?? null, body: JSON.parse(String(init!.body)) });
      return post();
    }
    throw new Error(`unexpected ${url}`);
  }) as unknown as typeof fetch;
  let state: WatchdogState = {};
  const deps = { lookupOnly: new Set<string>(), fetch: f, now: () => T0, answers: noAnswers, loadState: () => state, saveState: (_p: string, s: WatchdogState) => void (state = s) };
  return { deps, posts, reads, getState: () => state, setState: (s: WatchdogState) => void (state = s) };
}

describe('runHostWatchdog', () => {
  it('pings a silent host over the hub with a snooze button and reports the counts', async () => {
    const h = harness({ bella: `bella ${hb(130).toISOString()} tick ok`, otto: `otto ${hb(5).toISOString()} tick ok` });
    const o = await runHostWatchdog(cfg, h.deps);
    expect(o.line).toBe('examined 3 hosts, 1 silent, 1 pinged, 1 no-heartbeat, 0 future-dated');
    expect(h.reads).toHaveLength(3);
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]!.auth).toBe('Bearer notifytok');
    expect(h.posts[0]!.body).toMatchObject({ from: 'Claude via lab watchdog', severity: 'page', key: 'bella-silent', actions: [{ id: 'snooze-bella', label: "They'll be back" }] });
    expect(h.posts[0]!.body.message).toContain('130 minutes');
    expect(h.getState().bella!.alertId).toBe('AL-AAAAA');
  });

  it('records a silent lookup-only host at severity log, with no button and no ping', async () => {
    const h = harness({ bella: `bella ${hb(130).toISOString()} tick ok`, otto: `otto ${hb(5).toISOString()} tick ok` }, () => new Response(JSON.stringify({ id: 'AL-BBBBB', outcome: 'recorded' }), { status: 200 }));
    const o = await runHostWatchdog(cfg, { ...h.deps, lookupOnly: new Set(['bella']) });
    expect(o.line).toBe('examined 3 hosts, 1 silent, 0 pinged, 1 no-heartbeat, 0 future-dated, 1 recorded for lookup');
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]!.body.severity).toBe('log');
    expect(h.posts[0]!.body.actions).toBeUndefined();
  });

  it('does not ping twice across runs', async () => {
    const h = harness({ bella: `bella ${hb(130).toISOString()} tick ok` });
    await runHostWatchdog(cfg, h.deps);
    await runHostWatchdog(cfg, h.deps);
    expect(h.posts).toHaveLength(1);
  });

  it('reads the stored alert id for answers and snoozes', async () => {
    const h = harness({ bella: `bella ${hb(130).toISOString()} tick ok` });
    await runHostWatchdog(cfg, h.deps);
    const asked: string[] = [];
    const deps = { ...h.deps, now: () => at(12 * 60 + 1), answers: { answers: async (id: string) => (asked.push(id), [{ action: 'snooze-bella', at: 'x' }]) } };
    await runHostWatchdog(cfg, deps);
    expect(asked).toEqual(['AL-AAAAA']);
    expect(h.posts).toHaveLength(1);
    expect(h.getState().bella!.snoozed).toBe(true);
  });

  it('treats a missing note and an unparsable time as no heartbeat, never a ping', async () => {
    const h = harness({ bella: 'garbage', otto: 404 });
    const o = await runHostWatchdog(cfg, h.deps);
    expect(o.line).toBe('examined 3 hosts, 0 silent, 0 pinged, 3 no-heartbeat, 0 future-dated');
    expect(h.posts).toHaveLength(0);
  });

  it('throws on a failed read and posts nothing', async () => {
    const h = harness({ bella: `bella ${hb(130).toISOString()} tick ok`, otto: 500 });
    await expect(runHostWatchdog(cfg, h.deps)).rejects.toThrow('HTTP 500');
    expect(h.posts).toHaveLength(0);
  });

  it('throws when the hub refuses, and leaves no record so the next run retries', async () => {
    const h = harness({ bella: `bella ${hb(130).toISOString()} tick ok` }, () => new Response('{}', { status: 401 }));
    await expect(runHostWatchdog(cfg, h.deps)).rejects.toThrow('not confirmed');
    expect(h.getState()).toEqual({});
  });

  it('throws when the hub drops the post as a repeat, so no ping is claimed', async () => {
    const h = harness({ bella: `bella ${hb(130).toISOString()} tick ok` }, () => new Response(JSON.stringify({ id: 'AL-AAAAA', outcome: 'repeat' }), { status: 200 }));
    await expect(runHostWatchdog(cfg, h.deps)).rejects.toThrow('not confirmed');
    expect(h.getState()).toEqual({});
  });

  it('stops at the hourly cap', async () => {
    const h = harness({ bella: `bella ${hb(130).toISOString()} tick ok` });
    const sentLog = Array(6).fill(T0.getTime());
    await expect(runHostWatchdog(cfg, { ...h.deps, sentLog })).rejects.toThrow('6 pings an hour');
    expect(h.posts).toHaveLength(0);
    expect(h.getState()).toEqual({});
  });
});

describe('alertLogAnswers', () => {
  it('reads answer events for one alert id and ignores the rest', async () => {
    const p = join(mkdtempSync(join(tmpdir(), 'wd-')), 'alert-events.jsonl');
    writeFileSync(
      p,
      [
        { ts: '2026-12-21T12:01:00Z', id: 'AL-AAAAA', kind: 'answer', monitors: [], detail: 'snooze-bella' },
        { ts: '2026-12-21T12:02:00Z', id: 'AL-BBBBB', kind: 'answer', monitors: [], detail: 'snooze-otto' },
        { ts: '2026-12-21T12:00:00Z', id: 'AL-AAAAA', kind: 'hub', monitors: [], detail: 'text' },
      ].map((e) => JSON.stringify(e)).join('\n') + '\nnot json answer\n',
    );
    expect(await alertLogAnswers(p).answers('AL-AAAAA')).toEqual([{ action: 'snooze-bella', at: '2026-12-21T12:01:00Z' }]);
    expect(await alertLogAnswers('').answers('AL-AAAAA')).toEqual([]);
    expect(await alertLogAnswers(join(tmpdir(), 'nope.jsonl')).answers('AL-AAAAA')).toEqual([]);
  });
});

describe('watchdogStatePath', () => {
  it('uses the unit state directory when systemd sets one, and an explicit path over it', () => {
    expect(watchdogStatePath({ STATE_DIRECTORY: '/var/lib/lab-agent' })).toBe('/var/lib/lab-agent/host-watchdog-state.json');
    expect(watchdogStatePath({ STATE_DIRECTORY: '/var/lib/lab-agent/' })).toBe('/var/lib/lab-agent/host-watchdog-state.json');
    expect(watchdogStatePath({ STATE_DIRECTORY: '/var/lib/a:/var/lib/b' })).toBe('/var/lib/a/host-watchdog-state.json');
    expect(watchdogStatePath({ STATE_DIRECTORY: '/var/lib/lab-agent', LAB_WATCHDOG_STATE: '/tmp/x.json' })).toBe('/tmp/x.json');
  });
  it('keeps the relative default only when neither is set', () => {
    expect(watchdogStatePath({})).toBe('host-watchdog-state.json');
    expect(watchdogStatePath({ STATE_DIRECTORY: '  ' })).toBe('host-watchdog-state.json');
  });
});

import { describe, expect, it } from 'bun:test';
import { CodexQuotaWatch } from './codex-quota.js';

const BLOCKED = '5-hour: 100.0% used, limit 95.0%, resets Dec 26 4:58 PM ET (over)\nweekly: 40.0% used, limit 95.0%, resets Dec 28 9:00 AM ET\nBLOCKED BY: 5-hour\nrate_limit_reached';
const at = () => new Date('2026-12-21T23:30:00Z');

describe('CodexQuotaWatch', () => {
  it('starts unknown, never ok', () => {
    expect(new CodexQuotaWatch(at).snapshot()).toEqual({ state: 'unknown', at: null, blockedBy: null, limits: [], runsSeen: 0 });
  });
  it('a quota refusal blocks, with the window and each limit line', () => {
    const w = new CodexQuotaWatch(at);
    w.note({ exitCode: 1, tail: BLOCKED });
    expect(w.snapshot()).toEqual({
      state: 'blocked',
      at: '2026-12-21T23:30:00.000Z',
      blockedBy: '5-hour',
      limits: ['5-hour: 100.0% used, limit 95.0%, resets Dec 26 4:58 PM ET (over)', 'weekly: 40.0% used, limit 95.0%, resets Dec 28 9:00 AM ET'],
      runsSeen: 1,
    });
  });
  it('a finished run clears the block', () => {
    const w = new CodexQuotaWatch(at);
    w.note({ exitCode: 1, tail: BLOCKED });
    w.note({ exitCode: 0, tail: 'done' });
    expect(w.snapshot()).toMatchObject({ state: 'ok', blockedBy: null, limits: [], runsSeen: 2 });
  });
  it('an ssh failure or timeout leaves the state as it was, and counts the run', () => {
    const w = new CodexQuotaWatch(at);
    w.note({ exitCode: null, tail: 'killed' });
    expect(w.snapshot()).toMatchObject({ state: 'unknown', runsSeen: 1 });
    w.note({ exitCode: 1, tail: BLOCKED });
    w.note({ exitCode: 255, tail: 'ssh: refused' });
    expect(w.snapshot()).toMatchObject({ state: 'blocked', blockedBy: '5-hour', runsSeen: 3 });
  });
  it('a snapshot is a copy', () => {
    const w = new CodexQuotaWatch(at);
    w.note({ exitCode: 1, tail: BLOCKED });
    w.snapshot().limits.push('x');
    expect(w.snapshot().limits).toHaveLength(2);
  });
});

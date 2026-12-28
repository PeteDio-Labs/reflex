/**
 * The merge desk's decision table (PET-645). Every gate is tested by the case that would
 * merge if the gate were missing.
 */
import { describe, it, expect } from 'bun:test';
import { decide, blockingRounds, HOLD_LABEL, type Facts } from './decide.js';
import type { CodexReview } from './codex.js';

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);

function review(verdict: CodexReview['verdict'], commitId = HEAD, at = '2026-10-16T01:00:00Z'): CodexReview {
  return { verdict, commitId, url: `https://example.test/${commitId}/${at}`, submittedAt: at };
}

function facts(over: Partial<Facts> = {}, pull: Partial<Facts['pull']> = {}): Facts {
  return {
    repoFullName: 'PeteDio-Labs/petedio-workspace',
    defaultBranch: 'main',
    authors: new Set(['petedillo']),
    noCi: false,
    pull: {
      number: 7,
      title: 'docs',
      draft: false,
      author: 'petedillo',
      headSha: HEAD,
      headRepo: 'PeteDio-Labs/petedio-workspace',
      baseRef: 'main',
      htmlUrl: 'https://github.com/PeteDio-Labs/petedio-workspace/pull/7',
      labels: [],
      state: 'open',
      merged: false,
      mergeCommitSha: null,
      mergeable: true,
      mergeableState: 'clean',
      ...pull,
    },
    classification: { tier: 0, reasons: ['README.md: prose'], pathCount: 1 },
    codex: [review('no-blocking')],
    checks: { total: 2, passed: 2, pending: [], failed: [], skipped: [] },
    unresolvedThreads: 0,
    memory: {},
    ...over,
  };
}

describe('what the desk merges on its own', () => {
  it('merges a tier-0 PR with a clean Codex review of the head', () => {
    expect(decide(facts())).toMatchObject({ kind: 'merge', sha: HEAD });
  });

  it('merges tier 1 the same way', () => {
    expect(decide(facts({ classification: { tier: 1, reasons: [], pathCount: 1 } })).kind).toBe('merge');
  });

  it('merges with zero checks only in a repo on DESK_NO_CI_REPOS', () => {
    const none = { total: 0, passed: 0, pending: [], failed: [], skipped: [] };
    expect(decide(facts({ checks: none, noCi: true })).kind).toBe('merge');
    expect(decide(facts({ checks: none }))).toMatchObject({ kind: 'ask', why: 'no check ran on the head' });
  });
});

describe('what goes to Pedro', () => {
  it('asks for a tap on tier 2', () => {
    expect(decide(facts({ classification: { tier: 2, reasons: [], pathCount: 1 } }))).toMatchObject({ kind: 'ask', why: 'tier 2' });
  });

  it('asks for a tap when a check was skipped or neutral, even in a no-CI repo', () => {
    const checks = { total: 2, passed: 1, pending: [], failed: [], skipped: ['validate (skipped)'] };
    expect(decide(facts({ checks, noCi: true }))).toMatchObject({ kind: 'ask', why: 'checks did not run: validate (skipped)' });
  });

  describe('required checks (PET-862)', () => {
    const mk = (passedNames: string[], skipped: string[], pending: string[] = []) => ({
      total: passedNames.length + skipped.length + pending.length,
      passed: passedNames.length,
      passedNames,
      pending,
      failed: [],
      skipped,
    });
    const required = ['validate', 'gate'];

    it('merges when only non-required checks skipped by workflow condition', () => {
      const checks = mk(['validate', 'gate'], ['apply (skipped)', 'plan-gate (skipped)', 'full (skipped)', 'nightly (skipped)']);
      expect(decide(facts({ checks, requiredChecks: required }))).toMatchObject({ kind: 'merge' });
    });

    it('still asks when a required check skipped', () => {
      const checks = mk(['gate'], ['validate (skipped)', 'apply (skipped)']);
      expect(decide(facts({ checks, requiredChecks: required }))).toMatchObject({ kind: 'ask', why: 'checks did not run: validate (skipped)' });
    });

    it('still asks when a required check never reported', () => {
      const checks = mk(['validate'], ['apply (skipped)']);
      expect(decide(facts({ checks, requiredChecks: required }))).toMatchObject({ kind: 'ask', why: 'checks did not run: gate (not reported)' });
    });

    it('treats every skip as blocking when the required list is unreadable', () => {
      const checks = mk(['validate', 'gate'], ['apply (skipped)']);
      expect(decide(facts({ checks, requiredChecks: null }))).toMatchObject({ kind: 'ask', why: 'checks did not run: apply (skipped)' });
    });

    it('still waits on a failing or pending check', () => {
      const failed = { ...mk(['validate'], []), failed: ['gate (failure)'] };
      expect(decide(facts({ checks: failed, requiredChecks: required }))).toMatchObject({ kind: 'wait' });
      expect(decide(facts({ checks: mk(['validate'], [], ['gate']), requiredChecks: required }))).toMatchObject({ kind: 'wait' });
    });
  });

  it('asks for a tap when Codex escalates, whatever the tier', () => {
    expect(decide(facts({ codex: [review('escalate')] }))).toMatchObject({ kind: 'ask', why: 'Codex escalated it to you' });
  });
});

describe('skips', () => {
  it.each([
    ['a draft', facts({}, { draft: true }), 'draft'],
    ['a fork', facts({}, { headRepo: 'someone/petedio-workspace' }), 'from a fork'],
    ['a stranger', facts({}, { author: 'mallory' }), 'author mallory is not on DESK_AUTHORS'],
    ['another base', facts({}, { baseRef: 'release' }), 'targets release, not main'],
    ['a held PR', facts({}, { labels: [HOLD_LABEL] }), `labelled ${HOLD_LABEL}`],
    ['a closed PR', facts({}, { state: 'closed' }), 'not open'],
  ])('skips %s', (_name, f, reason) => {
    expect(decide(f)).toEqual({ kind: 'skip', reason });
  });

  it('matches authors without regard to case', () => {
    expect(decide(facts({}, { author: 'PeteDillo' })).kind).toBe('merge');
  });
});

describe('Codex', () => {
  it('queues a review when none is of the head, at the tier effort', () => {
    expect(decide(facts({ codex: [review('no-blocking', OLD)] }))).toEqual({ kind: 'queue', sha: HEAD, effort: 'low' });
    expect(
      decide(facts({ codex: [], classification: { tier: 2, reasons: [], pathCount: 1 } })),
    ).toEqual({ kind: 'queue', sha: HEAD, effort: 'high' });
  });

  it('never counts a clean review of an older head', () => {
    expect(decide(facts({ codex: [review('no-blocking', OLD)] })).kind).toBe('queue');
  });

  it('queues a head once', () => {
    expect(decide(facts({ codex: [], memory: { queuedSha: HEAD, queueRunning: true } })).kind).toBe('wait');
    expect(decide(facts({ codex: [], memory: { queuedSha: HEAD, queueFailedSha: HEAD, queueTries: 3 } }))).toEqual({
      kind: 'wait',
      reason: 'queueing Codex failed for this head',
    });
  });

  it('retries a failed queue call after fifteen minutes, three calls per head', () => {
    const now = Date.parse('2026-11-07T12:00:00Z');
    const at = (min: number) => new Date(now - min * 60_000).toISOString();
    const q = (failedMin: number, tries: number) =>
      decide(facts({ codex: [], now, memory: { queuedSha: HEAD, queueFailedSha: HEAD, queueFailedAt: at(failedMin), queueTries: tries } })).kind;
    expect(q(5, 1)).toBe('wait');
    expect(q(20, 1)).toBe('queue');
    expect(q(20, 2)).toBe('queue');
    expect(q(20, 3)).toBe('wait');
  });

  it('waits on changes requested', () => {
    expect(decide(facts({ codex: [review('changes-requested')] }))).toEqual({ kind: 'wait', reason: 'Codex requested changes on the head' });
  });

  it('reads the newest verdict on the head', () => {
    const codex = [review('changes-requested', HEAD, '2026-10-16T01:00:00Z'), review('no-blocking', HEAD, '2026-10-16T02:00:00Z')];
    expect(decide(facts({ codex })).kind).toBe('merge');
  });

  it('stops after two blocking rounds instead of queueing a third', () => {
    const codex = [review('changes-requested', OLD, '2026-10-16T01:00:00Z'), review('changes-requested', 'c'.repeat(40), '2026-10-16T02:00:00Z')];
    expect(decide(facts({ codex }))).toMatchObject({ kind: 'stop', sha: HEAD });
    expect(decide(facts({ codex, memory: { extraRounds: 1 } })).kind).toBe('queue');
  });

  it('queues the same head again after a Review again tap, and ignores the verdict from before it', () => {
    const blocked = [review('changes-requested', OLD, '2026-10-16T01:00:00Z'), review('changes-requested', HEAD, '2026-10-16T02:00:00Z')];
    expect(decide(facts({ codex: blocked })).kind).toBe('stop');
    const memory = { extraRounds: 1, requeueSha: HEAD, requeuedAt: '2026-10-16T03:00:00.000Z' };
    expect(decide(facts({ codex: blocked, memory }))).toEqual({ kind: 'queue', sha: HEAD, effort: 'low' });
    expect(decide(facts({ codex: blocked, memory: { ...memory, queuedSha: HEAD, queueRunning: true } })).kind).toBe('wait');
    const after = [...blocked, review('no-blocking', HEAD, '2026-10-16T04:00:00Z')];
    expect(decide(facts({ codex: after, memory })).kind).toBe('merge');
  });

  it('counts a commit blocked twice as one round', () => {
    const codex = [review('changes-requested', OLD, '2026-10-16T01:00:00Z'), review('changes-requested', OLD, '2026-10-16T02:00:00Z')];
    expect(blockingRounds(codex)).toHaveLength(1);
  });
});

describe('the merge gates', () => {
  it.each([
    ['mergeability unknown', facts({}, { mergeable: null })],
    ['a conflict', facts({}, { mergeable: false, mergeableState: 'dirty' })],
    ['a failing check', facts({ checks: { total: 2, passed: 1, pending: [], failed: ['ci (failure)'], skipped: [] } })],
    ['a pending check', facts({ checks: { total: 2, passed: 1, pending: ['ci'], failed: [], skipped: [] } })],
    ['an open thread', facts({ unresolvedThreads: 1 })],
  ])('waits on %s', (_name, f) => {
    expect(decide(f).kind).toBe('wait');
  });

  it('holds a tier-2 PR on the same gates before it asks', () => {
    expect(decide(facts({ classification: { tier: 2, reasons: [], pathCount: 1 }, unresolvedThreads: 2 })).kind).toBe('wait');
  });
});

describe('Codex waits for a settled head', () => {
  it('waits while checks run or fail, and not after Review again', () => {
    const running = { total: 1, passed: 0, pending: ['ci'], failed: [], skipped: [] };
    const red = { total: 1, passed: 0, pending: [], failed: ['ci'], skipped: [] };
    expect(decide(facts({ codex: [], checks: running })).kind).toBe('wait');
    expect(decide(facts({ codex: [], checks: red })).kind).toBe('wait');
    expect(decide(facts({ codex: [], checks: running, memory: { requeueSha: HEAD } })).kind).toBe('queue');
  });
});

describe('automatic retries wait for a settled head too', () => {
  const red = { total: 1, passed: 0, pending: [], failed: ['ci'], skipped: [] };
  const failed = { queuedSha: HEAD, queueFailedSha: HEAD, queueFailedAt: new Date(0).toISOString() };

  it('holds a failed-call retry and a quota retry', () => {
    for (const memory of [failed, { ...failed, queueHeldUntil: new Date(1).toISOString() }]) {
      expect(decide(facts({ codex: [], memory })).kind).toBe('queue');
      expect(decide(facts({ codex: [], memory, checks: red }))).toMatchObject({ kind: 'wait', reason: 'failing: ci; Codex waits for a green head' });
    }
  });
});

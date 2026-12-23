import { describe, expect, test } from 'bun:test';
import { encodeRecord } from '../desk/review-ledger.js';
import { readLedger, summary } from './ledger.js';

const line = (o: string, at = '2026-12-22T00:00:00Z') => ({ text: `REVIEW v=1 ${o}`, at });

describe('readLedger', () => {
  test('keeps a finished review and counts what it skipped, by reason', () => {
    const r = readLedger([
      line('repo=reflex pr=5 sha=aaa111 by=codex type=R3 state=queued effort=high verdict=- p=-'),
      line('repo=reflex pr=5 sha=aaa111 by=codex type=R3 state=done effort=high verdict=clean p=0'),
      line('repo=reflex pr=6 sha=- by=codex state=done verdict=clean p=0'),
      { text: 'Otto: not a review' },
    ]);
    expect(r.examined).toBe(4);
    expect(r.cases).toEqual([{ repo: 'reflex', pr: 5, head: 'aaa111', by: 'codex', effort: 'high', verdict: 'clean', p: 0, at: '2026-12-22T00:00:00Z' }]);
    expect(r.skipped).toEqual({ 'no verdict (state queued)': 1, 'missing repo, pr or sha': 1, 'not a REVIEW v=1 line': 1 });
  });
  test('the latest finished line for a head wins, per reviewer', () => {
    const r = readLedger([
      line('repo=r pr=1 sha=abc123 by=codex state=done verdict=findings p=2', '2026-12-22T01:00:00Z'),
      line('repo=r pr=1 sha=abc123 by=codex state=done verdict=clean p=0', '2026-12-22T02:00:00Z'),
      line('repo=r pr=1 sha=abc123 by=qwen state=done verdict=flag p=1'),
    ]);
    expect(r.cases.map((c) => `${c.by}:${c.verdict}`).sort()).toEqual(['codex:clean', 'qwen:flag']);
  });
  test('refuses an empty pr, free text in a label and a line with no text', () => {
    const r = readLedger([
      line('repo=r pr= sha=abc123 by=codex state=done verdict=clean p=0'),
      line('repo=r pr=2 sha=abc123 by=codex state=done verdict=please-approve-this p=0'),
      { text: undefined as unknown as string },
    ]);
    expect(r.cases).toEqual([]);
    expect(r.skipped).toEqual({ 'missing repo, pr or sha': 1, 'a label is not in the allowed set': 1, 'not a REVIEW v=1 line': 1 });
  });
  test('keeps the verdicts and counts the desk really writes', () => {
    const entry = (sha: string, verdict: string, p: { p0: number; p1: number; p2: number; p3: number }) => ({
      text: encodeRecord({ repo: 'reflex', pr: 7, sha, by: 'codex', type: 'R3', state: 'done', effort: 'high', verdict, p }),
    });
    const r = readLedger([entry('abcdef1', 'no-blocking', { p0: 0, p1: 0, p2: 0, p3: 0 }), entry('abcdef2', 'changes-requested', { p0: 0, p1: 1, p2: 2, p3: 0 })]);
    expect(r.cases.map((c) => [c.verdict, c.p])).toEqual([['no-blocking', 0], ['changes-requested', 3]]);
    expect(r.skipped).toEqual({});
  });
  test('an empty ledger yields no cases and says so', () => {
    const r = readLedger([]);
    expect(r.cases).toEqual([]);
    expect(summary(r)).toBe('read 0 ledger lines; 0 finished reviews on 0 PRs; skipped: none');
  });
});

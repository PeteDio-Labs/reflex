import { describe, expect, it } from 'bun:test';
import { scoreReviews, type Scored } from './score.js';

const row = (pr: number, reviewer: string, verdict: string | null, over: Partial<Scored> = {}): Scored => ({ at: '2026-12-23T00:00:00Z', repo: 'reflex', pr, headSha: 'a'.repeat(12), reviewer, state: 'done', verdict, ...over });

describe('scoreReviews (PET-1237)', () => {
  it('counts caught, missed and false alarms against the reference, with both baselines', () => {
    const s = scoreReviews([
      row(1, 'qwen', 'changes-requested'), row(1, 'codex', 'changes-requested'),
      row(2, 'qwen', 'no-blocking'), row(2, 'claude', 'changes-requested'),
      row(3, 'qwen', 'changes-requested'), row(3, 'claude-standin', 'no-blocking'),
      row(4, 'qwen', 'no-blocking'), row(4, 'claude', 'no-blocking'),
      row(5, 'qwen', 'too-large'), row(5, 'claude', 'no-blocking'),
      row(6, 'qwen', 'no-blocking'),
    ]);
    expect(s).toEqual({ heads: 6, noWord: 1, noReference: 1, paired: 4, agree: 2, caught: 1, missed: 1, falseAlarm: 1, alwaysBlock: 2, alwaysClean: 2, byReference: { codex: 1, claude: 3 } });
  });

  it('prefers Codex, takes the newest word, and ignores another head or an unfinished review', () => {
    const s = scoreReviews([
      row(1, 'qwen', 'no-blocking'),
      row(1, 'claude', 'changes-requested'),
      row(1, 'codex', 'changes-requested'),
      row(1, 'codex', 'no-blocking', { at: '2026-12-23T01:00:00Z' }),
      row(2, 'qwen', 'no-blocking'),
      row(2, 'codex', 'changes-requested', { headSha: 'b'.repeat(12) }),
      row(2, 'claude', 'changes-requested', { state: 'queued' }),
    ]);
    expect(s).toMatchObject({ paired: 1, agree: 1, noReference: 1, byReference: { codex: 1, claude: 0 } });
  });

  it('is all zero on an empty ledger', () => {
    expect(scoreReviews([])).toMatchObject({ heads: 0, paired: 0, agree: 0 });
  });
});

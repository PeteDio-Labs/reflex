import { describe, expect, it } from 'bun:test';
import { encodeRecord, type ReviewRecord } from '../../desk/review-ledger.js';
import { latestPerReviewer, parseReview, reviewsTool } from './reviews.js';

const rec = (o: Partial<ReviewRecord> = {}) =>
  encodeRecord({ repo: 'reflex', pr: 7, sha: 'abcdef1', by: 'codex', state: 'done', type: 'R2', verdict: 'no-blocking', p: { p0: 0, p1: 1, p2: 0, p3: 0 }, url: 'https://x/y', ...o });
const entry = (at: string, text: string, tags = ['review']) => ({ id: at, at, who: 'claude', text, tags });
const NOW = Date.parse('2026-12-22T12:00:00Z');
const cfg = (entries: unknown[]) => ({
  baseUrl: 'http://h:8530',
  token: 't',
  now: () => NOW,
  fetch: (async () => new Response(JSON.stringify({ entries, examined: entries.length }))) as unknown as typeof fetch,
});

describe('parseReview', () => {
  it('reads a record and defaults the counts', () => {
    const r = parseReview(entry('2026-12-22T01:00:00Z', rec()))!;
    expect(r).toMatchObject({ repo: 'reflex', pr: 7, headSha: 'abcdef1', reviewer: 'codex', state: 'done', type: 'R2', verdict: 'no-blocking' });
    expect(r.findings).toEqual({ p0: 0, p1: 1, p2: 0, p3: 0 });
  });
  it('returns null without the tag, with bad JSON or with an unknown state', () => {
    expect(parseReview(entry('a', rec(), ['other']))).toBeNull();
    expect(parseReview(entry('a', 'not json'))).toBeNull();
    expect(parseReview(entry('a', rec({ state: 'weird' as never })))).toBeNull();
  });
});

describe('lab_reviews', () => {
  it('filters, sorts newest first and says what it read', async () => {
    const t = reviewsTool(cfg([
      entry('2026-12-21T01:00:00Z', rec({ pr: 1 })),
      entry('2026-12-22T01:00:00Z', rec({ pr: 2, by: 'claude' })),
      entry('2026-12-22T02:00:00Z', 'not a review', ['note']),
      entry('2026-12-22T03:00:00Z', 'broken'),
    ]));
    const out = await t.run({});
    expect((out.data as { reviews: Array<{ pr: number }> }).reviews.map((r) => r.pr)).toEqual([2, 1]);
    expect(out.source).toContain('read 4 entries');
    expect(out.source).toContain('3 tagged review');
    expect(out.source).toContain('1 did not parse');
    const only = await t.run({ reviewer: 'codex' });
    expect((only.data as { reviews: unknown[] }).reviews).toHaveLength(1);
  });
  it('throws when the read hit its limit and nothing matched', async () => {
    const many = Array.from({ length: 500 }, (_, i) => entry(`2026-12-22T00:${String(i % 60).padStart(2, '0')}:00Z`, 'x', ['note']));
    await expect(reviewsTool(cfg(many)).run({})).rejects.toThrow('entry limit');
  });
  it('keeps one review per PR and reviewer', () => {
    const a = parseReview(entry('2026-12-22T01:00:00Z', rec({ state: 'queued' })))!;
    const b = parseReview(entry('2026-12-22T02:00:00Z', rec()))!;
    expect(latestPerReviewer([a, b])).toEqual([b]);
  });
});

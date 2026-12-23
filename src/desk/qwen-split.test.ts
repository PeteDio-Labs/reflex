import { describe, expect, it } from 'bun:test';
import { splittingReviewer } from './qwen-split.js';
import { userPrompt, type DiffPart, type QwenReviewer } from './qwen.js';
import { buildPrompt, splitDiff } from '../review-replay/split.js';
import type { QwenVerdict } from './decide.js';

const file = (name: string, size: number) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n+${'x'.repeat(size)}`;
const limits = { maxDiffChars: 1_000, partChars: 800, maxParts: 4 };

function fake(...words: QwenVerdict[]) {
  const asked: { diff: string; part?: DiffPart }[] = [];
  const inner: QwenReviewer = { review: async ({ diff, part }) => (asked.push({ diff, part }), words[asked.length - 1] ?? 'clean') };
  return { asked, reviewer: splittingReviewer(inner, limits) };
}

describe('splittingReviewer (CHG-0027)', () => {
  const long = [file('a.ts', 600), file('b.ts', 600), file('c.ts', 600)].join('\n');

  it('passes a short diff through whole', async () => {
    const { asked, reviewer } = fake();
    expect(await reviewer.review({ title: 't', diff: file('a.ts', 10) })).toBe('clean');
    expect(asked).toEqual([{ diff: file('a.ts', 10), part: undefined }]);
  });

  it('reads every part of a long diff and is clean only when all are', async () => {
    const { asked, reviewer } = fake();
    expect(await reviewer.review({ title: 't', diff: long })).toBe('clean');
    expect(asked.map((a) => a.part?.index)).toEqual([1, 2, 3]);
    expect(asked[0]!.part!.files).toEqual(['a.ts', 'b.ts', 'c.ts']);
  });

  it('blocks on one blocking part and stops there', async () => {
    const { asked, reviewer } = fake('unreadable', 'block');
    expect(await reviewer.review({ title: 't', diff: long })).toBe('block');
    expect(asked).toHaveLength(2);
  });

  it('is not clean when one part has no readable word', async () => {
    expect(await fake('clean', 'unreadable', 'clean').reviewer.review({ title: 't', diff: long })).toBe('unreadable');
  });

  it('reads nothing when there are too many parts, or no file to split', async () => {
    const many = fake();
    expect(await many.reviewer.review({ title: 't', diff: [1, 2, 3, 4, 5].map((i) => file(`${i}.ts`, 600)).join('\n') })).toBe('too-large');
    expect(await many.reviewer.review({ title: 't', diff: 'x'.repeat(2_000) })).toBe('too-large');
    expect(many.asked).toEqual([]);
  });

  it('asks the prompt the replay cases score', () => {
    const chunks = splitDiff(long, 800);
    const files = ['a.ts', 'b.ts', 'c.ts'];
    for (const c of chunks) expect(userPrompt('t', c.text, { index: c.index, total: c.total, files })).toBe(buildPrompt('t', c, files).prompt);
  });
});

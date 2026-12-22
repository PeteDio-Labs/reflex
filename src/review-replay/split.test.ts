import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { SKILL_SYSTEM, buildPrompt, combineVerdicts, parseDiff, splitDiff } from './split.js';
import { SYSTEM } from '../desk/qwen.js';

const hunk = (n: number, body = 'x'.repeat(40)) => `@@ -${n},1 +${n},1 @@\n-old${n}\n+${body}`;
const file = (p: string, hunks: string[]) => `diff --git a/${p} b/${p}\nindex 1..2 100644\n--- a/${p}\n+++ b/${p}\n${hunks.join('\n')}`;

describe('splitDiff', () => {
  test('parses files and hunks', () => {
    const d = [file('a.ts', [hunk(1), hunk(9)]), file('b.sh', [hunk(2)])].join('\n');
    const f = parseDiff(d);
    expect(f.map((x) => [x.path, x.hunks.length])).toEqual([['a.ts', 2], ['b.sh', 1]]);
    expect(f[0]!.head).toContain('+++ b/a.ts');
  });

  test('a small diff is one chunk with no part note', () => {
    const d = file('a.ts', [hunk(1)]);
    const c = splitDiff(d, 5000);
    expect(c).toHaveLength(1);
    expect(buildPrompt('t', c[0]!, ['a.ts']).prompt).not.toContain('part 1 of');
  });

  test('chunks fit and repeat the file header; every hunk appears exactly once', () => {
    const hunks = Array.from({ length: 12 }, (_, i) => hunk(i * 10 + 1, 'y'.repeat(300) + i));
    const d = file('big.ts', hunks);
    const c = splitDiff(d, 1200);
    expect(c.length).toBeGreaterThan(2);
    for (const k of c) {
      expect(k.text.length).toBeLessThanOrEqual(1200);
      expect(k.text.startsWith('diff --git a/big.ts')).toBe(true);
    }
    const all = c.map((k) => k.text).join('\n');
    for (let i = 0; i < 12; i++) expect(all.split(`y${i === 0 ? '' : ''}`).length).toBeGreaterThan(1);
    for (let i = 0; i < 12; i++) expect(all.split(`-old${i * 10 + 1}\n`).length - 1).toBe(1);
  });

  test('a hunk longer than the limit is cut at lines and says so', () => {
    const long = `@@ -1,60 +1,60 @@\n${Array.from({ length: 60 }, (_, i) => `+line ${i} ${'z'.repeat(40)}`).join('\n')}`;
    const c = splitDiff(file('c.ts', [long]), 1500);
    expect(c.length).toBeGreaterThan(1);
    expect(c.every((k) => k.text.length <= 1500)).toBe(true);
    expect(c.slice(1).every((k) => k.text.includes('(hunk continues)'))).toBe(true);
  });

  test('a cut hunk with long lines still fits, markers included', () => {
    const long = `@@ -1,3 +1,3 @@\n${Array.from({ length: 6 }, () => `+${'w'.repeat(700)}`).join('\n')}`;
    const c = splitDiff(file('d.ts', [long]), 1000);
    expect(c.every((k) => k.text.length <= 1000)).toBe(true);
  });

  test('the prompt names every file and uses the desk system prompt', () => {
    const d = [file('a.ts', [hunk(1, 'q'.repeat(900))]), file('b.ts', [hunk(1, 'r'.repeat(900))])].join('\n');
    const c = splitDiff(d, 1300);
    const p = buildPrompt('Title', c[1]!, ['a.ts', 'b.ts']);
    expect(p.system).toBe(SYSTEM);
    expect(p.prompt).toContain('part 2 of 2');
    expect(p.prompt).toContain('a.ts, b.ts');
  });
});

describe('skill arm', () => {
  test('swaps only the system prompt and keeps the desk verdict line', () => {
    const c = splitDiff(file('a.ts', [hunk(1)]), 5000)[0]!;
    const d = buildPrompt('t', c, ['a.ts']);
    const k = buildPrompt('t', c, ['a.ts'], 'skill');
    expect(k.prompt).toBe(d.prompt);
    expect(k.system).toBe(SKILL_SYSTEM);
    expect(k.system).toContain('VERDICT: BLOCK');
    expect(k.system).toContain('VERDICT: CLEAN');
  });
});

describe('ci arm', () => {
  test('adds the check results before the diff and nothing else', () => {
    const c = splitDiff(file('a.ts', [hunk(1)]), 5000)[0]!;
    const k = buildPrompt('t', c, ['a.ts'], 'ci', 'parse: failure\nvalidate: success');
    expect(k.system).toBe(SKILL_SYSTEM);
    expect(k.prompt).toContain('parse: failure');
    expect(k.prompt.indexOf('parse: failure')).toBeLessThan(k.prompt.indexOf('Diff:'));
    expect(buildPrompt('t', c, ['a.ts'], 'ci', '').prompt).toBe(buildPrompt('t', c, ['a.ts'], 'skill').prompt);
  });
});

describe('combineVerdicts', () => {
  test('one BLOCK blocks, all CLEAN is clean, a bad part holds, none is unreadable', () => {
    expect(combineVerdicts(['VERDICT: CLEAN', 'VERDICT: BLOCK\nx']).verdict).toBe('block');
    expect(combineVerdicts(['VERDICT: CLEAN', 'VERDICT: CLEAN']).verdict).toBe('clean');
    expect(combineVerdicts(['VERDICT: CLEAN', 'hmm']).verdict).toBe('unreadable');
    expect(combineVerdicts([]).verdict).toBe('unreadable');
  });
});

describe('Codex never reaches the prompt', () => {
  test('no replay module imports the grades store', () => {
    for (const f of ['split.ts', 'run.ts', 'cli.ts']) {
      const src = readFileSync(new URL(`./${f}`, import.meta.url), 'utf8');
      expect(src.split('\n').filter((l) => /^\s*import /.test(l) && /codex/i.test(l))).toEqual([]);
    }
  });
});

describe('runCase', () => {
  test('sends every prompt through the gateway, two at a time, and combines the verdicts', async () => {
    const { runCase } = await import('./run.js');
    let inFlight = 0;
    let peak = 0;
    const bodies: string[] = [];
    const fake = (async (_u: unknown, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body)) as { caller: string; messages: { content: string }[] };
      bodies.push(`${b.caller}|${b.messages[1]!.content}`);
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      const block = b.messages[1]!.content.includes('BAD');
      return Response.json({ ok: true, text: block ? 'VERDICT: BLOCK\nbad' : 'VERDICT: CLEAN' });
    }) as unknown as typeof fetch;
    const prompts = ['a', 'b BAD', 'c', 'd'].map((p) => ({ system: 's', prompt: p }));
    const r = await runCase({ url: 'http://g', token: 't' }, { id: 'x', prompts }, { fetchImpl: fake });
    expect(r.parts).toEqual(['clean', 'block', 'clean', 'clean']);
    expect(r.verdict).toBe('block');
    expect(peak).toBe(2);
    expect(bodies.every((b) => b.startsWith('review-replay|'))).toBe(true);
  });
});

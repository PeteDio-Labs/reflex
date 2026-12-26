import { describe, expect, it } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import cases from './exam-cases.json' with { type: 'json' };
import { examPrompts, judge, type ExamCase } from './exam.js';
import { runExamJob, type ExamJobDeps } from './exam-job.js';

const diff = 'diff --git a/x.sh b/x.sh\n--- a/x.sh\n+++ b/x.sh\n@@ -1 +1 @@\n-a\n+b';
const bug: ExamCase = { id: 'b', repo: 'o/r', sha: 's', expect: 'block', files: ['dir/x.sh'], words: 'argv|command line' };

describe('reviewer exam (CHG-0040)', () => {
  it('counts the bug as named only when a blocking reply names its file and says what is wrong', () => {
    expect(judge(bug, ['VERDICT: BLOCK\nx.sh:1 puts a secret on the command line'])).toEqual({ verdict: 'block', named: true });
    expect(judge(bug, ['VERDICT: BLOCK\ny.sh:1 puts a secret on the command line'])).toEqual({ verdict: 'block', named: false });
    expect(judge(bug, ['VERDICT: CLEAN\nx.sh argv is fine'])).toEqual({ verdict: 'clean', named: false });
    expect(judge(bug, ['VERDICT: CLEAN', 'no verdict here']).verdict).toBe('unreadable');
    expect(judge(bug, []).verdict).toBe('unreadable');
  });

  it('keeps the labels out of every prompt, and a hosted prompt under the gateway limit', () => {
    const big = `diff --git a/x.sh b/x.sh\n--- a/x.sh\n+++ b/x.sh\n@@ -1 +1 @@\n${'+line of code\n'.repeat(5000)}`;
    for (const reviewer of ['qwen', 'haiku'] as const) {
      for (const p of examPrompts(reviewer, big)) {
        expect(p.prompt.length).toBeLessThanOrEqual(20_000);
        expect(p.prompt).not.toContain('argv|command line');
      }
    }
  });

  it('holds 15 buggy and 15 clean cases, each with a full commit id and a pattern that compiles', () => {
    const all = cases as ExamCase[];
    expect(all.filter((c) => c.expect === 'block').length).toBe(15);
    expect(all.filter((c) => c.expect === 'clean').length).toBe(15);
    expect(new Set(all.map((c) => c.id)).size).toBe(30);
    for (const c of all) expect(c.sha).toMatch(/^[0-9a-f]{40}$/);
    for (const c of all.filter((c) => c.expect === 'block')) expect(new RegExp(c.words!).source.length).toBeGreaterThan(0);
  });

  it('saves each run, asks nothing twice, and gives up on a run that fails twice', async () => {
    let calls = 0;
    const lines: string[] = [];
    const deps: ExamJobDeps = {
      gateway: { url: 'http://g', token: 't' } as never,
      path: join(mkdtempSync(join(tmpdir(), 'exam-')), 's.json'),
      pauseMs: 0,
      cases: [bug],
      log: { info: (m) => lines.push(m), warn: (m) => lines.push(m) },
      fetchImpl: (async () => new Response(diff)) as unknown as typeof fetch,
      ask: async (_g, reviewer) => {
        calls++;
        if (reviewer === 'haiku') throw new Error('cap reached');
        return 'VERDICT: BLOCK\nx.sh:1 argv';
      },
    };
    expect(await runExamJob(deps)).toEqual({ done: 1, wanted: 2 });
    await runExamJob(deps);
    await runExamJob(deps);
    expect(calls).toBe(3);
    expect(lines.join('\n')).toContain('qwen: blocked 1 of 1 buggy changes and named the bug in 1');
    expect(lines.join('\n')).toContain('(1 of 2 runs)');
  });

  it('spends no attempt on a refused call, and stops asking that reviewer until the next start', async () => {
    let haiku = 0;
    let capped = true;
    const deps: ExamJobDeps = {
      gateway: { url: 'http://g', token: 't' } as never,
      path: join(mkdtempSync(join(tmpdir(), 'exam-')), 's.json'),
      pauseMs: 0,
      cases: [bug, { ...bug, id: 'c' }],
      log: { info: () => {}, warn: () => {} },
      fetchImpl: (async () => new Response(diff)) as unknown as typeof fetch,
      ask: async (_g, reviewer) => {
        if (reviewer === 'haiku' && capped) {
          haiku++;
          throw new Error('llm gateway answered 429: budget_blocked');
        }
        return 'VERDICT: CLEAN';
      },
    };
    expect(await runExamJob(deps)).toEqual({ done: 2, wanted: 4 });
    expect(await runExamJob(deps)).toEqual({ done: 2, wanted: 4 });
    expect(haiku).toBe(2);
    capped = false;
    expect(await runExamJob(deps)).toEqual({ done: 4, wanted: 4 });
  });
});

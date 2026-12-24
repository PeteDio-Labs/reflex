import { describe, expect, it } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { laneFor, runContextJob, type ContextJobDeps } from './context-job.js';

const diff = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b';

describe('context job (PET-1237)', () => {
  it('saves each run, goes on after a failure, and calls no model once all are saved', async () => {
    let calls = 0;
    let down = true;
    const lines: string[] = [];
    const deps: ContextJobDeps = {
      gateway: { url: 'http://g', token: 't' } as never,
      path: join(mkdtempSync(join(tmpdir(), 'ctx-')), 's.json'),
      runs: 2,
      cases: [{ id: 'a', head: 'h', expect: 'block' }],
      log: { info: (m) => lines.push(m), warn: (m) => lines.push(m) },
      fetchImpl: (async (url: string) => new Response(String(url).includes('/compare/') ? diff : 'body')) as unknown as typeof fetch,
      pauseMs: 0,
      tools: { a: 'lint: ok', b: 'lint: ok' },
      ask: async () => {
        calls++;
        if (down) throw new Error('down');
        return 'VERDICT: BLOCK';
      },
    };
    expect(await runContextJob(deps)).toEqual({ done: 0, wanted: 10 });
    expect(calls).toBe(5);
    down = false;
    expect(await runContextJob(deps)).toEqual({ done: 10, wanted: 10 });
    expect(lines.join('\n')).toContain('parts14: caught 2 of 2');
    calls = 0;
    await runContextJob(deps);
    expect(calls).toBe(0);
  });

  it('saves a run that fails twice as failed, but never one of parts14, whose lane comes and goes', async () => {
    let calls = 0;
    const deps: ContextJobDeps = {
      gateway: { url: 'http://g', token: 't' } as never,
      path: join(mkdtempSync(join(tmpdir(), 'ctx-')), 's.json'),
      runs: 1,
      pauseMs: 0,
      tools: { a: 'lint: ok', b: 'lint: ok' },
      cases: [{ id: 'a', head: 'h', expect: 'block' }],
      log: { info: () => {}, warn: () => {} },
      fetchImpl: (async (url: string) => new Response(String(url).includes('/compare/') ? diff : 'body')) as unknown as typeof fetch,
      ask: async () => {
        calls++;
        throw new Error('down');
      },
    };
    await runContextJob(deps);
    expect(await runContextJob(deps)).toEqual({ done: 4, wanted: 5 });
    await runContextJob(deps);
    expect(calls).toBe(11);
  });
});

describe('context job lanes (PET-1237)', () => {
  it('keeps the 14B arm small enough that the gateway serves it the 14B model', () => {
    expect(laneFor('parts14')).toEqual({ lane: 'laptop', numCtx: 8192 });
    expect(laneFor('parts')).toEqual({ lane: '3060ti', numCtx: 16384 });
  });
});

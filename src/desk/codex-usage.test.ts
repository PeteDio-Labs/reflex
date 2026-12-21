import { describe, expect, it } from 'bun:test';
import { codexUsageReporter, usageResult, type CodexRun } from './codex-usage.js';
import { CodexQueue } from './codex.js';

const run = (over: Partial<CodexRun> = {}): CodexRun => ({ repo: 'reflex', pr: 7, effort: 'high', startedAt: 1000, seconds: 12.5, exitCode: 0, tail: 'done', ...over });

describe('usageResult', () => {
  it('maps exit codes and the quota refusal', () => {
    expect(usageResult(run())).toBe('ok');
    expect(usageResult(run({ exitCode: 1, tail: 'BLOCKED BY: weekly\ncodex-quota refused' }))).toBe('rate_limited');
    expect(usageResult(run({ exitCode: 2, tail: 'bad' }))).toBe('error');
    expect(usageResult(run({ exitCode: null, tail: 'killed' }))).toBe('timeout');
  });
});

describe('codexUsageReporter', () => {
  it('is off with no gateway', () => expect(codexUsageReporter(null, { warn() {} })).toBeUndefined());
  it('posts one record with no text, and a failed post only warns', async () => {
    const sent: Array<{ url: string; auth: string; body: Record<string, unknown> }> = [];
    const warns: string[] = [];
    const ok = (async (url: string, init: RequestInit) => {
      sent.push({ url, auth: (init.headers as Record<string, string>).authorization ?? '', body: JSON.parse(init.body as string) });
      return new Response('{}', { status: 201 });
    }) as unknown as typeof fetch;
    codexUsageReporter({ url: 'http://t', token: 'tok' }, { warn: (m) => warns.push(m) }, ok)!(run({ tail: 'secret finding text' }));
    await new Promise((r) => setTimeout(r, 5));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe('http://t/v1/record');
    expect(sent[0]!.auth).toBe('Bearer tok');
    expect(sent[0]!.body).toEqual({ caller: 'codex-review', model: 'codex', effort: 'high', seconds: 12.5, result: 'ok', requestId: 'reflex-7-1000' });
    expect(JSON.stringify(sent[0]!.body)).not.toContain('secret');
    const bad = (async () => new Response('no', { status: 404 })) as unknown as typeof fetch;
    codexUsageReporter({ url: 'http://t', token: 'tok' }, { warn: (m) => warns.push(m) }, bad)!(run());
    await new Promise((r) => setTimeout(r, 5));
    expect(warns).toEqual(['codex usage record: Thalamus answered 404']);
  });
});

describe('CodexQueue onRun', () => {
  const opts = { target: 'u@h', keyPath: '/k', knownHostsPath: '/kh', timeoutMs: 1000 };
  it('reports each run, and a throwing reporter changes nothing', async () => {
    const seen: CodexRun[] = [];
    const q = new CodexQueue({ ...opts, spawn: async () => ({ exitCode: 0, output: 'ok' }), onRun: (r) => seen.push(r) });
    expect((await q.enqueue('reflex', 7, 'high')).ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ repo: 'reflex', pr: 7, effort: 'high', exitCode: 0 });
    const boom = new CodexQueue({ ...opts, spawn: async () => ({ exitCode: 1, output: 'x' }), onRun: () => { throw new Error('x'); } });
    expect((await boom.enqueue('reflex', 8, 'low')).ok).toBe(false);
  });
  it('reports a spawn failure as a run with no exit code', async () => {
    const seen: CodexRun[] = [];
    const q = new CodexQueue({ ...opts, spawn: async () => { throw new Error('ssh gone'); }, onRun: (r) => seen.push(r) });
    await q.enqueue('reflex', 9, 'low');
    expect(seen[0]).toMatchObject({ exitCode: null, tail: 'ssh gone' });
  });
});

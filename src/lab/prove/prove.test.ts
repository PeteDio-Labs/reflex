import { describe, expect, test } from 'bun:test';
import { recallCheck, QUESTIONS } from './recall.js';
import { reflexCheck } from './reflex.js';
import { plannerCheck } from './planner.js';
import { ProveRunner } from './runner.js';
import type { Check, Step } from './types.js';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fake = (route: (url: URL, init?: RequestInit) => Response) => (async (u: string, init?: RequestInit) => route(new URL(u), init)) as unknown as typeof fetch;
const steps = async (c: Check) => (await c()) as Step[];

describe('recall', () => {
  const search = (refFor: (q: string) => string, fresh = 200) =>
    recallCheck({ baseUrl: 'http://recall:1', token: 't', fetch: fake((u) => (u.pathname === '/freshz' ? json({ index: { age_minutes: 3 } }, fresh) : json({ hits: [{ ref: refFor(u.searchParams.get('q')!) }] }))) });
  const right = (q: string) => QUESTIONS.find((x) => x.q === q)!.expect[0]!;

  test('passes when the index is fresh and every question finds its note', async () => {
    const r = await steps(search(right));
    expect(r).toHaveLength(QUESTIONS.length + 1);
    expect(r.every((s) => s.ok)).toBe(true);
  });

  test('fails on a stale index and on a wrong note', async () => {
    expect((await steps(search(right, 503)))[0]!.ok).toBe(false);
    expect((await steps(search(() => 'Other.md'))).slice(1).every((s) => !s.ok)).toBe(true);
  });

  test('counts a rerank that did not happen as a failure', async () => {
    const r = await steps(
      recallCheck({ baseUrl: 'http://recall:1', token: 't', rerank: true, fetch: fake((u) => (u.pathname === '/freshz' ? json({ index: {} }) : json({ hits: [{ ref: right(u.searchParams.get('q')!) }], rerank: { ok: false, reason: 'the model call failed' } }))) }),
    );
    expect(r.at(-1)).toMatchObject({ ok: false, saw: '0 of 4 reranked; the model call failed' });
    expect(r.slice(0, -1).every((s) => s.ok)).toBe(true);
  });

  test('is not run with no token', async () => {
    expect(await recallCheck(null)()).toHaveProperty('notRun');
  });
});

describe('reflex', () => {
  const now = Date.parse('2026-12-24T07:00:00Z');
  const desk = { state: 'running', lastPollAt: '2026-12-24T06:58:00Z', lastPollError: null, reposRead: 7, reposConfigured: 7, lastPollPrs: 4 };
  const drill = { requestId: 'abcdef0123456789', discordReady: true, triage: { configured: true, answered: true, by: 'local', evidenceLines: 3 } };
  const check = (units: string[], d: unknown = desk, dr: unknown = drill) => {
    const f = fake((u) => {
      if (u.pathname === '/health') return json({ desk: d });
      if (u.pathname === '/v1/prove/alert') return json(dr);
      return json({ status: 'success', data: { resultType: 'streams', result: units.map((unit) => ({ stream: { unit }, values: [['1798095600000000000', 'line']] })) } });
    });
    return reflexCheck({ baseUrl: 'http://reflex:1', askToken: 't', loki: { baseUrl: 'http://loki:1', fetch: f }, fetch: f, now: () => now, sleep: async () => {} });
  };
  const all = ['pete-bot.service', 'lab-agent.service', 'llm-gateway.service'];

  test('passes with a fresh desk, a hint and a full trace', async () => {
    const r = await steps(check(all));
    expect(r.map((s) => s.ok)).toEqual([true, true, true, true]);
  });

  test('names the service missing from the trace', async () => {
    const r = await steps(check(all.slice(0, 2)));
    expect(r[3]!.ok).toBe(false);
    expect(r[3]!.saw).toContain('missing llm-gateway.service');
  });

  test('fails when only the code template answered', async () => {
    const r = await steps(check(all, desk, { ...drill, triage: { ...drill.triage, by: 'reads' } }));
    expect(r[1]!.ok).toBe(false);
  });

  test('fails on a stale desk, and on a drill with no hint from the reads', async () => {
    const r = await steps(check(all, { ...desk, lastPollAt: '2026-12-24T01:00:00Z' }, { ...drill, triage: { configured: true, answered: false, evidenceLines: 0 } }));
    expect(r.map((s) => s.ok).slice(0, 3)).toEqual([false, false, false]);
  });
});

describe('planner', () => {
  test('is not run while unwired', async () => {
    expect(await plannerCheck(null)()).toHaveProperty('notRun');
  });

  test('passes only when every ask has a ticket', async () => {
    const run = (passed: boolean) => steps(plannerCheck({ gatewayUrl: 'http://g:1', token: 't', fetch: fake(() => json({ passed, needs: [{ met: passed }], verdicts: [{ passed: true }], items: [{}], sources: [{}] })) }));
    expect((await run(true)).every((s) => s.ok)).toBe(true);
    expect((await run(false)).at(-1)!.ok).toBe(false);
  });
});

describe('runner', () => {
  const ok: Check = async () => [{ name: 'a', ok: true, saw: 'x' }];
  const others = { media: ok, backups: ok, vault: ok, site: ok, memory: ok, models: ok, tracker: ok, telemetry: ok, signin: ok };
  const make = (recall: Check, record: ((l: string) => Promise<unknown>) | undefined = async () => {}, waitMs?: number) => new ProveRunner({ checks: { recall, reflex: ok, planner: ok, ...others }, record, waitMs });

  test('a pass gives a receipt and records it', async () => {
    const lines: string[] = [];
    const r = await make(ok, async (l) => lines.push(l)).run('recall');
    expect(r).toMatchObject({ verdict: 'pass' });
    expect((r as { proof: string }).proof).toBe(lines[0]!);
    expect(lines[0]).toMatch(/^prove:recall pass run=[0-9a-f]{8} 1\/1 at /);
  });

  test('a failed step, no steps and a lost receipt give no proof', async () => {
    for (const r of [
      await make(async () => [{ name: 'a', ok: false, saw: 'x' }]).run('recall'),
      await make(async () => []).run('recall'),
      await make(ok, async () => { throw new Error('down'); }).run('recall'),
      await new ProveRunner({ checks: { recall: ok, reflex: ok, planner: ok, ...others } }).run('recall'),
    ]) {
      expect(r).toMatchObject({ verdict: 'fail' });
      expect(r).not.toHaveProperty('proof');
    }
  });

  test('a slow check answers running, then last reads the outcome', async () => {
    let done!: (s: Step[]) => void;
    const runner = make(() => new Promise<Step[]>((r) => (done = r)), async () => {}, 1);
    expect(await runner.run('recall')).toMatchObject({ verdict: 'running' });
    expect(runner.last('recall')).toMatchObject({ verdict: 'running' });
    done([{ name: 'a', ok: true, saw: 'x' }]);
    await Bun.sleep(1);
    expect(runner.last('recall')).toMatchObject({ verdict: 'pass' });
  });
});

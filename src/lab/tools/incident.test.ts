import { describe, expect, test } from 'bun:test';
import { explainIncidentTool, RATE_MAX } from './incident.js';

const NOW = Date.parse('2026-12-23T12:00:00Z');
const gateway = { url: 'http://gw.test', token: 't' };

function loki(events: string[], errors: string[], seen: string[] = []) {
  const f = (async (u: string) => {
    const url = new URL(u);
    const q = url.searchParams.get('query')!;
    seen.push(`${q} ${url.searchParams.get('start')} ${url.searchParams.get('end')}`);
    const lines = q.startsWith('{job="events"}') ? events : errors;
    const values = lines.map((l, i) => [`${BigInt(NOW - 60_000 + i) * 1_000_000n}`, l]);
    return Response.json({ status: 'success', data: { result: lines.length ? [{ stream: { host: 'n8n-224' }, values }] : [] } });
  }) as unknown as typeof fetch;
  return { baseUrl: 'http://loki.test', fetch: f, now: () => NOW };
}

describe('explain_incident', () => {
  test('sends the events and error lines to the gateway and returns them beside the reading', async () => {
    const seen: string[] = [];
    let body: { caller: string; prompt: string } | null = null;
    const ask = (async (_u: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return Response.json({ message: { content: 'n8n stopped.' }, response: 'n8n stopped.', text: 'n8n stopped.' });
    }) as unknown as typeof fetch;
    const tool = explainIncidentTool(loki(['{"kind":"alert.firing","host":"n8n-224"}'], ['n8n: exit 1'], seen), gateway, { fetch: ask });
    const out = await tool.run({ host: 'n8n-224' });
    expect(out.source).toContain('1 event(s) and 1 error line(s)');
    expect((out.data as { explanation: string }).explanation).toBe('n8n stopped.');
    expect(body!.caller).toBe('incident-explain');
    expect(body!.prompt).toContain('alert.firing');
    expect(body!.prompt).toContain('n8n: exit 1');
    expect(seen).toHaveLength(2);
  });

  test('asks no model when there is nothing to read', async () => {
    const ask = (async () => {
      throw new Error('must not be called');
    }) as unknown as typeof fetch;
    const out = await explainIncidentTool(loki([], []), gateway, { fetch: ask }).run({ host: 'n8n-224', minutes: 30 });
    expect(out.source).toContain('no model was asked');
  });

  test('a gateway refusal reports the status and never the body', async () => {
    const ask = (async () => new Response('secret prompt echo', { status: 429 })) as unknown as typeof fetch;
    const tool = explainIncidentTool(loki([], ['boom']), gateway, { fetch: ask });
    await expect(tool.run({ host: 'n8n-224' })).rejects.toThrow(/HTTP 429$/);
  });

  test('a noisy window keeps the header and both lists inside the output cap, and says what it dropped', async () => {
    let prompt = '';
    const ask = (async (_u: string, init: RequestInit) => {
      prompt = JSON.parse(String(init.body)).prompt;
      return Response.json({ text: 'noisy.' });
    }) as unknown as typeof fetch;
    const long = Array.from({ length: 60 }, (_, i) => `${i} ${'x'.repeat(380)}`);
    const out = await explainIncidentTool(loki(long.slice(0, 40), long), gateway, { fetch: ask }).run({ host: 'n8n-224' });
    expect(prompt.startsWith('Host: n8n-224')).toBe(true);
    expect(prompt).toContain('EVENTS');
    expect(prompt.length).toBeLessThan(13_000);
    expect(JSON.stringify(out.data).length).toBeLessThan(14 * 1024);
    expect(out.source).toContain('oldest dropped to fit');
    expect(out.source).toContain('limit of 60 was reached');
  });

  test('allows one model call at a time and a set number an hour', async () => {
    const ask = (async () => Response.json({ text: 'ok.' })) as unknown as typeof fetch;
    const tool = explainIncidentTool(loki([], ['boom']), gateway, { fetch: ask, now: () => NOW });
    const both = await Promise.allSettled([tool.run({ host: 'n8n-224' }), tool.run({ host: 'n8n-224' })]);
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    for (let i = 1; i < RATE_MAX; i++) await tool.run({ host: 'n8n-224' });
    await expect(tool.run({ host: 'n8n-224' })).rejects.toThrow(/limit/);
  });

  test('asks no model when merged changes are all there is, and asks when an error line follows one', async () => {
    let asked = 0;
    const ask = (async () => {
      asked++;
      return Response.json({ text: 'x.' });
    }) as unknown as typeof fetch;
    const merged = '{"kind":"change.pr_merged","title":"stop n8n-224 crashing"}';
    const out = await explainIncidentTool(loki([merged], []), gateway, { fetch: ask }).run({ host: 'n8n-224' });
    expect(asked).toBe(0);
    expect(out.source).toContain('no model was asked');
    await explainIncidentTool(loki([merged], ['n8n: exit 1']), gateway, { fetch: ask }).run({ host: 'n8n-224' });
    expect(asked).toBe(1);
  });

  test('asks no model about a run that succeeded, and shows it the conclusion of one that failed', async () => {
    let prompt = '';
    const ask = (async (_u: string, init: RequestInit) => {
      prompt = JSON.parse(String(init.body)).prompt;
      return Response.json({ text: 'x.' });
    }) as unknown as typeof fetch;
    const run = (kind: string, data: object) => JSON.stringify({ kind, data: { stamp_ok: false, stamp_why: 'w'.repeat(500), pet: 'PET-1', ...data } });
    const good = [run('ApplyQueued', {}), run('ApplyFinished', { ok: true, conclusion: 'success' })];
    await explainIncidentTool(loki(good, []), gateway, { fetch: ask }).run({ host: 'n8n-224' });
    expect(prompt).toBe('');
    await explainIncidentTool(loki([run('ApplyFinished', { ok: false, conclusion: 'failure' })], []), gateway, { fetch: ask }).run({ host: 'n8n-224' });
    expect(prompt).toContain('"conclusion":"failure"');
    expect(prompt).not.toContain('stamp');
  });

  test('reads a record whole before it redacts it, and still redacts what it returns', async () => {
    const merged = JSON.stringify({ kind: 'change.pr_merged', title: 'fix secret: handling', key: 'password=hunter2hunter2' });
    const ask = (async () => Response.json({ text: 'x.' })) as unknown as typeof fetch;
    const out = await explainIncidentTool(loki([merged], []), gateway, { fetch: ask }).run({ host: 'n8n-224' });
    expect(out.source).toContain('no model was asked');
    expect(JSON.stringify(out.data)).not.toContain('hunter2hunter2');
  });
});

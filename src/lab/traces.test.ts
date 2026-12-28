import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { createTracePublisher, MAX_BATCH, MAX_BODY } from './traces.js';
import type { LabTool } from './tools/types.js';

const NOW = Date.parse('2027-01-10T09:41:30Z');
const tool = (name: string, run: LabTool['run']): LabTool => ({ name, description: 'x', input: z.object({}), run });

function setup(status = 200) {
  const sent: Array<{ body: string; headers: Record<string, string> }> = [];
  const logs: string[] = [];
  const pub = createTracePublisher({
    url: 'https://example.invalid/ingest',
    secret: 's'.repeat(32),
    now: () => NOW,
    log: (msg) => logs.push(msg),
    fetchImpl: (async (_u: unknown, init: RequestInit) => {
      sent.push({ body: init.body as string, headers: init.headers as Record<string, string> });
      return new Response('{}', { status });
    }) as unknown as typeof fetch,
  });
  return { pub, sent, logs };
}

describe('trace publisher', () => {
  test('a tool call leaves its name, outcome and time, and nothing it read', async () => {
    const { pub, sent } = setup();
    const tools = pub.wrap(new Map([
      ['find_host', tool('find_host', async () => ({ source: 'CANARY-SOURCE', data: 'CANARY-DATA' }))],
      ['get_guest', tool('get_guest', async () => { throw new Error('CANARY-ERROR'); })],
    ]));
    await tools.get('find_host')!.run({ name: 'CANARY-INPUT' });
    await expect(tools.get('get_guest')!.run({})).rejects.toThrow('CANARY-ERROR');
    await pub.flush();
    const { body, headers } = sent[0]!;
    expect(body).not.toContain('CANARY');
    const traces = JSON.parse(body).traces;
    expect(traces.map((t: { steps: unknown[] }) => t.steps[0])).toEqual([{ tool: 'find_host', ok: true, ms: 0 }, { tool: 'get_guest', ok: false, ms: 0 }]);
    expect(traces[0].at).toBe('2027-01-10T09:00:00Z');
    expect(headers['x-trace-sig']).toBe(createHmac('sha256', 's'.repeat(32)).update(`${headers['x-trace-ts']}.${body}`).digest('hex'));
  });

  test('what is playing is never recorded, and a person’s name is never sent', async () => {
    const { pub, sent } = setup();
    const ok = async () => ({ source: 's', data: 1 });
    const tools = pub.wrap(new Map([['get_now_playing', tool('get_now_playing', ok)], ['notify_pedro', tool('notify_pedro', ok)]]));
    await tools.get('get_now_playing')!.run({});
    await tools.get('notify_pedro')!.run({});
    await pub.flush();
    expect(JSON.parse(sent[0]!.body).traces.map((t: { steps: unknown[] }) => t.steps[0])).toEqual([{ tool: 'other', ok: true, ms: 0 }]);
  });

  test('a name the model made up is sent as other', async () => {
    const { pub, sent } = setup();
    pub.ask({ turns: 2, incomplete: false, usage: { input: 10, output: 5 }, toolCalls: [{ name: 'list_guests', ok: true }, { name: 'ssh_secret_host', ok: false }] }, ['list_guests']);
    await pub.flush();
    expect(JSON.parse(sent[0]!.body).traces[0].steps).toEqual([{ tool: 'list_guests', ok: true }, { tool: 'other', ok: false }]);
  });

  test('sends nothing when empty, batches, and says when AWS refuses', async () => {
    const { pub, sent, logs } = setup(401);
    await pub.flush();
    expect(sent).toHaveLength(0);
    for (let i = 0; i <= MAX_BATCH; i++) pub.ask({ turns: 1, incomplete: false, usage: { input: 0, output: 0 }, toolCalls: [] }, []);
    await pub.flush();
    expect(JSON.parse(sent[0]!.body).traces).toHaveLength(MAX_BATCH);
    expect(logs).toContain('traces refused');
  });

  test('a batch of long records stays under the ingest size limit and keeps the rest', async () => {
    const { pub, sent } = setup();
    const toolCalls = Array.from({ length: 32 }, () => ({ name: 'list_guests', ok: true }));
    for (let i = 0; i < MAX_BATCH; i++) pub.ask({ turns: 8, incomplete: false, usage: { input: 0, output: 0 }, toolCalls }, ['list_guests']);
    await pub.flush();
    await pub.flush();
    await pub.flush();
    expect(sent.every((s) => s.body.length <= MAX_BODY)).toBe(true);
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.reduce((n, s) => n + JSON.parse(s.body).traces.length, 0)).toBe(MAX_BATCH);
  });
});

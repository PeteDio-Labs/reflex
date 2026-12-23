/** The replay set and its scorer. A scorer that examines nothing must fail, not pass. */
import { describe, expect, it } from 'bun:test';
import type { CallModel } from '../../agent.js';
import { ollamaCaller } from '../../ollama.js';
import { CASES, THRESHOLDS } from './cases.js';
import { evaluate, runReplay } from './score.js';

const AVAILABLE = ['ask_doctor', 'trace_request', 'find_in_library', 'list_queue', 'list_queue_errors', 'check_vpn', 'check_storage_pools', 'check_disk_space', 'check_indexers'];

/** A model that answers every case correctly, from the case's own expectation. */
const perfect: CallModel = async (body) => {
  const last = (body.messages as Array<{ content: string }>).at(-1)!.content;
  const c = CASES.find((x) => x.question === last)!;
  return { content: [{ type: 'text', text: JSON.stringify({ intent: c.intent, ...(c.title ? { title: c.title } : {}), steps: [] }) }], stop_reason: 'end_turn' };
};

describe('replay set', () => {
  it('holds tonight\'s asks and the four failure traps', () => {
    const qs = CASES.map((c) => c.question.toLowerCase()).join(' | ');
    for (const word of ['runner', 'bear', 'survivor', 'severance', 'disk']) expect(qs).toContain(word);
    expect(CASES.length).toBeGreaterThanOrEqual(15);
    expect(new Set(CASES.map((c) => c.question)).size).toBe(CASES.length);
  });
  it('covers every intent', () => {
    const seen = new Set(CASES.map((c) => c.intent));
    for (const i of ['missing', 'status', 'queue', 'health', 'download', 'replace', 'subtitles', 'update', 'unclear']) expect(seen.has(i as never)).toBe(true);
  });
});

describe('scoring', () => {
  it('passes a perfect model and says how many cases it read', async () => {
    const r = await runReplay(CASES, AVAILABLE, perfect, 'qwen');
    const e = evaluate(r, THRESHOLDS);
    expect(e.examined).toBe(CASES.length);
    expect(e.failures).toEqual([]);
    expect(e.pass).toBe(true);
  });
  it('fails a model that returns garbage, on the parse rate', async () => {
    const r = await runReplay(CASES, AVAILABLE, async () => ({ content: [{ type: 'text', text: 'banana' }], stop_reason: 'end_turn' }), 'qwen');
    const e = evaluate(r, THRESHOLDS);
    expect(e.pass).toBe(false);
    expect(e.failures.join(' ')).toContain('parse');
  });
  it('counts an invented year in the raw plan even though validate removes it', async () => {
    const bad: CallModel = async (body) => {
      const c = CASES.find((x) => x.question === (body.messages as Array<{ content: string }>).at(-1)!.content)!;
      return { content: [{ type: 'text', text: JSON.stringify({ intent: c.intent, ...(c.title ? { title: `${c.title} 2019` } : {}), steps: [] }) }], stop_reason: 'end_turn' };
    };
    const e = evaluate(await runReplay(CASES, AVAILABLE, bad, 'qwen'), THRESHOLDS);
    expect(e.metrics.inventedYearRaw).toBeGreaterThan(0);
    expect(e.metrics.inventedYearValidated).toBe(0);
    expect(e.pass).toBe(false);
  });
  it('fails a model that reads a write request as a read', async () => {
    const wrong: CallModel = async () => ({ content: [{ type: 'text', text: '{"intent":"status","title":"Dune","steps":[]}' }], stop_reason: 'end_turn' });
    const e = evaluate(await runReplay(CASES, AVAILABLE, wrong, 'qwen'), THRESHOLDS);
    expect(e.metrics.writeRecall).toBeLessThan(1);
    expect(e.failures.join(' ')).toContain('write');
  });
  it('says why a plan did not parse, without echoing the reply', async () => {
    const r = await runReplay(CASES.slice(0, 2), AVAILABLE, async () => ({ content: [{ type: 'text', text: '{"intent":"party","steps":[]}' }], stop_reason: 'end_turn' }), 'qwen');
    expect(r[0]?.plan).toBeNull();
    expect(r[0]?.why).toContain('schema');
    expect(r[0]?.why).toContain('intent');
    const none = await runReplay(CASES.slice(0, 1), AVAILABLE, async () => ({ content: [{ type: 'text', text: 'banana' }], stop_reason: 'end_turn' }), 'qwen');
    expect(none[0]?.why).toBe('no JSON object in the reply');
    const dead = await runReplay(CASES.slice(0, 1), AVAILABLE, async () => { throw new Error('boom'); }, 'qwen');
    expect(dead[0]?.why).toContain('model call failed');
  });
  it('fails when nothing was examined', () => {
    const e = evaluate([], THRESHOLDS);
    expect(e.pass).toBe(false);
    expect(e.failures.join(' ')).toContain('examined 0');
  });
  it('fails on slow plans', async () => {
    const slow: CallModel = async (b) => { await new Promise((r) => setTimeout(r, 5)); return perfect(b); };
    const r = await runReplay(CASES, AVAILABLE, slow, 'qwen');
    expect(evaluate(r, { ...THRESHOLDS, p95Ms: 1 }).failures.join(' ')).toContain('p95');
  });
});

describe('plan calls ask for JSON', () => {
  it('sends format json to Ollama when the body asks for it', async () => {
    let sent: Record<string, unknown> = {};
    const f = (async (_u: string, init: { body: string }) => { sent = JSON.parse(init.body); return new Response(JSON.stringify({ message: { content: '{}' }, done_reason: 'stop' })); }) as unknown as typeof fetch;
    await ollamaCaller('http://o', 8192, f)({ model: 'm', max_tokens: 10, system: 's', messages: [{ role: 'user', content: 'q' }], format: 'json' });
    expect(sent.format).toBe('json');
    await ollamaCaller('http://o', 8192, f)({ model: 'm', max_tokens: 10, system: 's', messages: [{ role: 'user', content: 'q' }] });
    expect(sent.format).toBeUndefined();
  });
  it('passes a JSON schema through as format', async () => {
    let sent: Record<string, unknown> = {};
    const f = (async (_u: string | URL | Request, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ message: { content: '{}' } }));
    }) as unknown as typeof fetch;
    const schema = { type: 'object', properties: { act: { type: 'boolean' } }, required: ['act'] };
    await ollamaCaller('http://o', 8192, f)({ model: 'm', max_tokens: 10, system: 's', messages: [{ role: 'user', content: 'q' }], format: schema });
    expect(sent.format).toEqual(schema);
  });
  it('sends format json to the gateway too', async () => {
    let sent: Record<string, unknown> = {};
    const f = (async (_u: string, init: { body: string }) => { sent = JSON.parse(init.body); return new Response(JSON.stringify({ message: { content: '{}' }, done_reason: 'stop' })); }) as unknown as typeof fetch;
    await ollamaCaller('http://o', 8192, f, { url: 'http://g', token: 't'.repeat(20) })({ model: 'm', max_tokens: 10, system: 's', messages: [{ role: 'user', content: 'q' }], format: 'json' });
    expect(sent.format).toBe('json');
  });
});

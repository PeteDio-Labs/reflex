/** The machine behind POST /v1/media/ask: off, shadow and on. */
import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import type { CallModel, ModelResponse } from '../agent.js';
import { createLabHandler } from '../server.js';
import type { LabTool } from '../tools/index.js';
import { loadLabConfig } from '../config.js';

const ASK = 'a'.repeat(40);
const text = (t: string): ModelResponse => ({ content: [{ type: 'text', text: t }], stop_reason: 'end_turn' });
const toolUse = (name: string): ModelResponse => ({ content: [{ type: 'tool_use', id: 't1', name, input: {} }], stop_reason: 'tool_use' });
const mk = (name: string): LabTool => ({ name, description: name, input: z.object({}).passthrough(), run: async () => ({ source: `${name} read 2 items`, data: {} }) }) as LabTool;

function model(replies: ModelResponse[]) {
  const bodies: Array<Record<string, unknown>> = [];
  const call: CallModel = async (b) => { bodies.push(b); return replies[bodies.length - 1] ?? text('(script empty)'); };
  return { call, bodies };
}
const post = (h: (r: Request) => Promise<Response>, q: string) =>
  h(new Request('http://x/v1/media/ask', { method: 'POST', headers: { authorization: `Bearer ${ASK}`, 'content-type': 'application/json' }, body: JSON.stringify({ question: q, history: [] }) }));
const mediaTools = () => new Map([mk('list_queue'), mk('request_action')].map((t) => [t.name, t] as const));
const make = (mode: 'off' | 'shadow' | 'on', m: ReturnType<typeof model>, logs: Array<[string, unknown]>) =>
  createLabHandler({ askToken: ASK, tools: new Map(), mediaTools: mediaTools(), callModel: m.call, model: 'm', checks: {}, machine: mode, log: (msg, f) => logs.push([msg, f]) });

describe('LAB_MACHINE', () => {
  it('parses off, shadow and on, defaults to off, and refuses anything else', () => {
    const CA = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';
    const KEY = '-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----\n';
    const read = (p: string) => (p.endsWith('github-app.pem') ? KEY : CA);
    const env = {
      LAB_ASK_TOKEN: ASK, LAB_PVE_URL: 'https://192.168.50.10:8006', LAB_PVE_TOKEN_ID: 'lab-agent@pve!audit', LAB_PVE_TOKEN_SECRET: 'secret-value-123',
      LAB_VAULT_CLONE: '/v/a', LAB_IAC_CLONE: '/v/b', LAB_MEDIA_IAC_CLONE: '/v/c', LAB_GITHUB_APP_ID: '1234567', LAB_GITHUB_APP_INSTALLATION_ID: '89012345',
      LAB_VAULT_TOKEN: 'hvs.' + 'v'.repeat(24), LAB_NOTIFY_TOKEN: 'n'.repeat(40),
    };
    expect(loadLabConfig(env, read).machine).toBe('off');
    expect(loadLabConfig({ ...env, LAB_MACHINE: 'shadow' }, read).machine).toBe('shadow');
    expect(loadLabConfig({ ...env, LAB_MACHINE: 'on' }, read).machine).toBe('on');
    expect(() => loadLabConfig({ ...env, LAB_MACHINE: 'maybe' }, read)).toThrow();
    expect(loadLabConfig(env, read).skillAlert).toBe('off');
    expect(loadLabConfig({ ...env, LAB_SKILL_ALERT: 'on' }, read).skillAlert).toBe('on');
    expect(() => loadLabConfig({ ...env, LAB_SKILL_ALERT: 'shadow' }, read)).toThrow();
  });

  it('off: the original loop answers and the machine never plans', async () => {
    const m = model([text('plain answer')]);
    const res = await post(make('off', m, []), 'what is downloading');
    expect(((await res.json()) as { answer: string }).answer).toBe('plain answer');
    expect(m.bodies.length).toBe(1);
  });

  it('on: a read question goes through plan, act and report, and request_action is never offered', async () => {
    const m = model([text('{"intent":"queue","steps":[{"tool":"list_queue","args":{}}]}'), text('Two items are downloading.')]);
    const logs: Array<[string, unknown]> = [];
    const res = await post(make('on', m, logs), 'what is downloading');
    const body = (await res.json()) as { answer: string; toolCalls: Array<{ name: string }>; machine: { intent: string } };
    expect(body.answer).toBe('Two items are downloading.');
    expect(body.toolCalls.map((t) => t.name)).toEqual(['list_queue']);
    expect(body.machine.intent).toBe('queue');
    expect(JSON.stringify(m.bodies[0])).not.toContain('request_action');
    expect(logs.some(([msg]) => msg === 'media ask answered')).toBe(true);
    expect(logs.filter(([msg]) => msg === 'machine state').map(([, f]) => (f as { state: string }).state)).toEqual(['plan', 'validate', 'act', 'check', 'report']);
  });

  it('on: a write intent falls back to the original loop, so the Confirm flow is unchanged', async () => {
    const m = model([text('{"intent":"download","title":"Dune","steps":[]}'), toolUse('request_action'), text('Proposed.')]);
    const res = await post(make('on', m, []), 'get me Dune');
    expect(((await res.json()) as { answer: string }).answer).toBe('Proposed.');
    expect(m.bodies.length).toBe(3);
    expect(m.bodies[1]?.tools).toBeDefined();
  });

  it('on: a missing title on a healthy stack ends in the search card, which the server must pass through (PET-1069)', async () => {
    const f = (check: string, status: string) => ({ check, status, note: 'x' });
    const findings = ['check_storage_pools', 'check_disk_space', 'check_vpn', 'check_indexers', 'list_queue_errors'].map((c) => f(c, 'ok')).concat(f('trace_request', 'attention'));
    const card = { action: 'download', kind: 'movie', title: 'Dune', label: 'Search for Dune (Radarr)', confirm: true };
    const tools = new Map(
      ([
        { ...mk('ask_doctor'), input: z.object({ title: z.string().optional(), season: z.number().optional() }), run: async () => ({ source: 'doctor', data: { findings } }) },
        { ...mk('request_action'), input: z.object({ action: z.string(), title: z.string().optional(), season: z.number().optional() }), run: async () => ({ source: 'library', data: { proposal: card } }) },
      ] as LabTool[]).map((t) => [t.name, t] as const),
    );
    const m = model([text('{"intent":"missing","title":"Dune","steps":[]}'), text('Dune has no file.')]);
    const h = createLabHandler({ askToken: ASK, tools: new Map(), mediaTools: tools, callModel: m.call, model: 'm', checks: {}, machine: 'on', log: () => {} });
    const res = await post(h, 'why is Dune missing');
    const body = (await res.json()) as { proposals: unknown[]; machine?: unknown };
    expect(body.proposals).toEqual([card]);
    for (const b of m.bodies) expect(b.tools).toBeUndefined();
  });

  it('shadow: the original loop answers, then one plan call is logged beside the tools it used', async () => {
    const m = model([toolUse('list_queue'), text('Two items.'), text('{"intent":"queue","steps":[{"tool":"list_queue","args":{}}]}')]);
    const logs: Array<[string, unknown]> = [];
    const res = await post(make('shadow', m, logs), 'what is downloading');
    expect(((await res.json()) as { answer: string }).answer).toBe('Two items.');
    for (let i = 0; i < 50 && !logs.some(([msg]) => msg === 'machine shadow'); i++) await new Promise((r) => setTimeout(r, 10));
    const shadow = logs.find(([msg]) => msg === 'machine shadow')?.[1] as { intent: string; planned: string[]; used: string[]; requestId?: string };
    expect(shadow.intent).toBe('queue');
    expect(shadow.planned).toEqual(['list_queue']);
    expect(shadow.used).toEqual(['list_queue']);
  });
});

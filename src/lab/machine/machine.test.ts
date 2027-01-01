/**
 * The Pulse state machine (plan, validate, act, check, report). Written before the code.
 * The model is a script: each call returns the next canned reply and records its request body.
 */
import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { LabToolError, type LabTool } from '../tools/index.js';
import type { CallModel, ModelResponse } from '../agent.js';
import { withRequestId } from '../../utils/requestId.js';
import { ALL_INTENTS, HANDOFF_INTENTS, READ_INTENTS } from './intents.js';
import { classifyError } from './check.js';
import { parsePlan, validatePlan } from './plan.js';
import { planOnly, runMachine, MAX_MODEL_CALLS, MAX_REPLANS } from './machine.js';

const text = (t: string): ModelResponse => ({ content: [{ type: 'text', text: t }], stop_reason: 'end_turn' });
const plan = (p: unknown) => text(JSON.stringify(p));

function scripted(replies: ModelResponse[]) {
  const bodies: Array<Record<string, unknown>> = [];
  const call: CallModel = async (body) => {
    bodies.push(body);
    const r = replies[bodies.length - 1];
    if (!r) throw new Error('the script ran out of replies');
    return r;
  };
  return { call, bodies };
}

function tool(name: string, run: () => Promise<{ source: string; data: unknown }>): LabTool {
  return { name, description: name, input: z.object({ title: z.string().optional() }).passthrough(), run } as LabTool;
}
const ok = (name: string, data: unknown = { fine: true }) => tool(name, async () => ({ source: `${name} read 3 things`, data }));
const fails = (name: string, msg: string) => tool(name, async () => { throw new LabToolError(msg); });
const toolMap = (...ts: LabTool[]) => new Map(ts.map((t) => [t.name, t] as const));

describe('parsePlan', () => {
  it('reads JSON out of a fence or prose, and refuses what is not a plan', () => {
    expect(parsePlan('```json\n{"intent":"status","steps":[]}\n```')?.intent).toBe('status');
    expect(parsePlan('Sure! {"intent":"queue","steps":[{"tool":"list_queue","args":{}}]} done')?.steps[0]?.tool).toBe('list_queue');
    expect(parsePlan('no json here')).toBeNull();
    expect(parsePlan('{"intent":"nonsense","steps":[]}')).toBeNull();
    expect(parsePlan('{"steps":[]}')).toBeNull();
  });
});

describe('validatePlan', () => {
  const available = new Set(['ask_doctor', 'trace_request', 'list_queue', 'check_vpn', 'check_subtitles']);
  it('drops a tool the intent does not allow, and a tool that does not exist', () => {
    const r = validatePlan({ intent: 'queue', steps: [{ tool: 'list_queue', args: {} }, { tool: 'check_vpn', args: {} }, { tool: 'rm_rf', args: {} }] }, 'what is downloading', available);
    expect(r.plan.steps.map((s) => s.tool)).toEqual(['list_queue']);
    expect(r.notes.length).toBe(2);
  });
  it('adds ask_doctor with the title to a missing plan that skipped it', () => {
    const r = validatePlan({ intent: 'missing', title: 'The Runner', steps: [{ tool: 'trace_request', args: { title: 'The Runner' } }] }, 'why is The Runner missing', available);
    const doctor = r.plan.steps.find((s) => s.tool === 'ask_doctor');
    expect(doctor?.args).toEqual({ title: 'The Runner' });
    expect(r.plan.steps[0]?.tool).toBe('ask_doctor');
  });
  it('does not add ask_doctor where it is not offered', () => {
    const r = validatePlan({ intent: 'missing', steps: [] }, 'why is nothing downloading', new Set(['list_queue']));
    expect(r.plan.steps).toEqual([]);
  });
  it('drops a year the user did not type, and keeps one they did', () => {
    const a = validatePlan({ intent: 'status', title: 'The Runner', year: 2019, steps: [] }, 'is The Runner there', available);
    expect(a.plan.year).toBeUndefined();
    expect(a.notes.join(' ')).toContain('year');
    const b = validatePlan({ intent: 'status', title: 'Runner', year: 2019, steps: [] }, 'is Runner (2019) there', available);
    expect(b.plan.year).toBe(2019);
  });
  it('strips the year from a title argument too', () => {
    const r = validatePlan({ intent: 'status', title: 'The Runner 2019', steps: [{ tool: 'trace_request', args: { title: 'The Runner 2019' } }] }, 'is The Runner there', available);
    expect(r.plan.steps[0]?.args).toEqual({ title: 'The Runner' });
  });
});

describe('plan prompt and parsing (replay findings, 2026-12-11)', () => {
  it('accepts a step written as a bare tool name', () => {
    const p = parsePlan('{"intent":"health","steps":["check_indexers",{"tool":"check_vpn"}]}');
    expect(p?.steps.map((s) => s.tool)).toEqual(['check_indexers', 'check_vpn']);
  });
  it('tells the model what replace means, to keep the season out of the title, and shows an example per hard case', async () => {
    const m = scripted([plan({ intent: 'status', steps: [] })]);
    await planOnly('x', ['trace_request'], m.call, 'qwen', new AbortController().signal);
    const sys = JSON.stringify(m.bodies[0]?.system);
    expect(sys).toContain('wrong film');
    expect(sys).toContain('never in the title');
    expect(sys).toContain('even for a health question');
    for (const intent of ['replace', 'missing', 'health', 'download']) expect(sys).toContain(`\\"intent\\":\\"${intent}\\"`);
  });
});

describe('plan prompt examples', () => {
  it('never use a replay case as an example, so a green replay is not memorised', async () => {
    const { CASES } = await import('./replay/cases.js');
    const m = scripted([plan({ intent: 'status', steps: [] })]);
    await planOnly('x', ['trace_request'], m.call, 'qwen', new AbortController().signal);
    const sys = (m.bodies[0]?.system as Array<{ text: string }>)[0]!.text.toLowerCase();
    for (const c of CASES) expect(sys).not.toContain(`"${c.question.toLowerCase()}"`);
  });
});

describe('empty fields (replay 2026-12-11)', () => {
  it('reads an empty or null optional field as absent', () => {
    const p = parsePlan('{"intent":"queue","title":"","season":null,"year":null,"steps":[],"ask_user":null}');
    expect(p?.intent).toBe('queue');
    expect(p?.title).toBeUndefined();
    expect(parsePlan('{"intent":"missing","title":"  ","steps":["ask_doctor"]}')?.steps[0]?.tool).toBe('ask_doctor');
  });
  it('still refuses a plan with no intent or a bad one', () => {
    expect(parsePlan('{"intent":"","steps":[]}')).toBeNull();
    expect(parsePlan('{"title":"X","steps":[]}')).toBeNull();
  });
});

describe('validatePlan: review fixes', () => {
  const available = new Set(['ask_doctor', 'trace_request', 'list_queue', 'check_vpn', 'check_storage_pools', 'check_indexers']);
  it('keeps a year the user typed inside the title', () => {
    const r = validatePlan({ intent: 'status', title: 'Blade Runner 2049', steps: [{ tool: 'trace_request', args: {} }] }, 'is Blade Runner 2049 downloaded', available);
    expect(r.plan.steps[0]?.args).toEqual({ title: 'Blade Runner 2049' });
  });
  it('writes the arguments itself and ignores the ones the model wrote', () => {
    const r = validatePlan({ intent: 'status', title: 'Dune', season: 2, steps: [{ tool: 'trace_request', args: { title: 'Evil', admin: true } }] }, 'where is Dune season 2', available);
    expect(r.plan.steps[0]?.args).toEqual({ title: 'Dune', season: 2 });
  });
  it('falls back to the intent default when the plan names no read, and drops a titled read with no title', () => {
    expect(validatePlan({ intent: 'queue', steps: [] }, 'what is downloading', available).plan.steps.map((s) => s.tool)).toEqual(['list_queue']);
    expect(validatePlan({ intent: 'health', steps: [] }, 'is everything ok', available).plan.steps.map((s) => s.tool)).toEqual(['check_vpn', 'check_storage_pools', 'check_indexers']);
    const r = validatePlan({ intent: 'status', steps: [] }, 'where is it', available);
    expect(r.plan.steps).toEqual([]);
    expect(r.notes.join(' ')).toContain('needs a title');
  });
});

describe('classifyError: review fixes', () => {
  it('reads 401 only as an HTTP status, and ranks refused above timeout', () => {
    expect(classifyError('read 401 files')).toBe('other');
    expect(classifyError('answered HTTP 403')).toBe('auth');
    expect(classifyError('connection refused after a timeout')).toBe('refused');
    expect(classifyError('connect ETIMEDOUT 10.0.0.1')).toBe('timeout');
    expect(classifyError('empty password')).toBe('other');
  });
});

describe('classifyError', () => {
  it('maps error text to a class and never returns the text', () => {
    expect(classifyError('tracerr answered HTTP 401 for http://192.168.50.237')).toBe('auth');
    expect(classifyError('media-doctor refused the Pulse token (HTTP 401)')).toBe('auth');
    expect(classifyError('The operation timed out after 30000 ms')).toBe('timeout');
    expect(classifyError('connection refused 192.168.50.5:7878')).toBe('refused');
    expect(classifyError('something odd')).toBe('other');
  });
});

describe('runMachine', () => {
  const ctrl = () => new AbortController().signal;

  it('runs the doctor for a missing-title question the plan forgot, and sends the model no tools', async () => {
    const m = scripted([
      plan({ intent: 'missing', title: 'The Runner', steps: [{ tool: 'trace_request', args: { title: 'The Runner' } }] }),
      text('The doctor found the VPN down.'),
    ]);
    const ran: string[] = [];
    const t = toolMap(
      tool('ask_doctor', async () => { ran.push('ask_doctor'); return { source: 'doctor read 6 checks', data: { flagged: ['vpn'] } }; }),
      tool('trace_request', async () => { ran.push('trace_request'); return { source: 'trace read', data: {} }; }),
    );
    const out = await runMachine('why is The Runner missing', t, m.call, 'qwen', ctrl());
    expect(out.kind).toBe('done');
    expect(ran).toContain('ask_doctor');
    expect(m.bodies.length).toBe(2);
    for (const b of m.bodies) expect(b.tools).toBeUndefined();
    if (out.kind === 'done') {
      expect(out.result.answer).toContain('VPN');
      expect(out.result.toolCalls.map((c) => c.name)).toContain('ask_doctor');
      expect(out.result.machine.intent).toBe('missing');
    }
  });

  it('never shows the model raw tool error text, and keeps it for the journal', async () => {
    const m = scripted([plan({ intent: 'queue', steps: [{ tool: 'list_queue', args: {} }] }), plan({ intent: 'queue', steps: [] }), text('I could not read the queue.')]);
    const t = toolMap(fails('list_queue', 'tracerr answered HTTP 500 at http://192.168.50.237:3020 token=abc123'));
    const out = await runMachine('what is downloading', t, m.call, 'qwen', ctrl());
    const reportBody = JSON.stringify(m.bodies[m.bodies.length - 1]);
    expect(reportBody).not.toContain('192.168.50.237');
    expect(reportBody).not.toContain('abc123');
    expect(reportBody).toContain('list_queue');
    if (out.kind === 'done') {
      expect(out.result.toolErrors?.[0]?.error).toContain('HTTP 500');
      expect(out.result.incomplete).toBe(true);
    }
  });

  it('replaces a report that names a tool with a template built from the results', async () => {
    const m = scripted([plan({ intent: 'queue', steps: [{ tool: 'list_queue', args: {} }] }), text('Please use choose to pick, or call list_queue again.')]);
    const out = await runMachine('what is downloading', toolMap(ok('list_queue', { items: 2 })), m.call, 'qwen', ctrl());
    expect(m.bodies.length).toBe(2);
    if (out.kind === 'done') {
      expect(out.result.answer).not.toContain('choose');
      expect(out.result.answer).toContain('list_queue read 3 things');
    }
  });

  it('replaces a report that writes a number the reads do not hold', async () => {
    const m = scripted([plan({ intent: 'queue', steps: [{ tool: 'list_queue', args: {} }] }), text('47 downloads are stuck.')]);
    const out = await runMachine('what is downloading', toolMap(ok('list_queue', { items: 2 })), m.call, 'qwen', ctrl());
    expect(out.kind).toBe('done');
    if (out.kind === 'done') {
      expect(out.result.answer).not.toContain('47');
      expect(out.result.answer).toContain('list_queue read 3 things');
      expect(out.result.machine.notes.join(' ')).toContain('the reads do not hold');
    }
  });

  it('prints what the read said when the report is rejected, not only its name', async () => {
    const m = scripted([plan({ intent: 'queue', steps: [{ tool: 'list_queue', args: {} }] }), text('47 downloads are stuck.')]);
    const said = '1 torrent(s) downloading or in the queue:\n  Show.S01E07 [downloading]';
    const out = await runMachine('what is downloading', toolMap(ok('list_queue', { ok: true, result: { text: said } })), m.call, 'qwen', ctrl());
    expect(out.kind === 'done' && out.result.answer).toBe(said);
  });

  it('keeps a report that writes the same numbers another way', async () => {
    const said = '1. Season 02 has 1,234 files.';
    const m = scripted([plan({ intent: 'queue', steps: [{ tool: 'list_queue', args: {} }] }), text(said)]);
    const out = await runMachine('what is downloading', toolMap(ok('list_queue', { season: 2, files: 1234 })), m.call, 'qwen', ctrl());
    expect(out.kind).toBe('done');
    if (out.kind === 'done') expect(out.result.answer).toBe(said);
  });

  it('replans after a failed step, caps replans, and caps model calls', async () => {
    const bad = plan({ intent: 'health', steps: [{ tool: 'check_vpn', args: {} }, { tool: 'check_indexers', args: {} }] });
    const m = scripted([bad, bad, bad, bad, bad, bad]);
    const t = toolMap(fails('check_vpn', 'The operation timed out'), fails('check_indexers', 'The operation timed out'));
    const out = await runMachine('is everything ok', t, m.call, 'qwen', ctrl());
    expect(m.bodies.length).toBeLessThanOrEqual(MAX_MODEL_CALLS);
    if (out.kind === 'done') {
      expect(out.result.machine.replans).toBeLessThanOrEqual(MAX_REPLANS);
      expect(out.result.incomplete).toBe(true);
    }
  });

  it('replans onto another tool when the first fails, and tells the plan what failed by class only', async () => {
    const m = scripted([
      plan({ intent: 'health', steps: [{ tool: 'check_vpn', args: {} }] }),
      plan({ intent: 'health', steps: [{ tool: 'check_indexers', args: {} }] }),
      text('Indexers look fine; the VPN read timed out.'),
    ]);
    const t = toolMap(fails('check_vpn', 'The operation timed out at 10.2.3.4'), ok('check_indexers'));
    const out = await runMachine('is everything ok', t, m.call, 'qwen', ctrl());
    expect(m.bodies.length).toBe(3);
    expect(JSON.stringify(m.bodies[1])).toContain('timeout');
    expect(JSON.stringify(m.bodies[1])).not.toContain('10.2.3.4');
    if (out.kind === 'done') expect(out.result.machine.replans).toBe(1);
  });

  it('hands a write intent back without running any tool', async () => {
    const m = scripted([plan({ intent: 'download', title: 'Dune', steps: [] })]);
    let ran = false;
    const t = toolMap(tool('list_queue', async () => { ran = true; return { source: 's', data: {} }; }));
    const out = await runMachine('get me Dune', t, m.call, 'qwen', ctrl());
    expect(out.kind).toBe('handoff');
    expect(ran).toBe(false);
    expect(m.bodies.length).toBe(1);
  });

  it('turns ask_user into a choose card built by code, with no tool run', async () => {
    const m = scripted([plan({ intent: 'unclear', steps: [], ask_user: { question: 'Which Runner?', options: [{ label: 'The Runner (2019)', reply: 'Is The Runner 2019 here' }, { label: 'Runner (2023)', reply: 'Is Runner 2023 here' }] } })]);
    const out = await runMachine('runner', toolMap(ok('trace_request')), m.call, 'qwen', ctrl());
    expect(out.kind).toBe('done');
    if (out.kind === 'done') {
      expect(out.result.proposals[0]).toMatchObject({ action: 'choose', confirm: false });
      expect(out.result.answer).toContain('Which Runner?');
      expect(out.result.toolCalls).toEqual([]);
    }
    expect(m.bodies.length).toBe(1);
  });

  it('hands off when the plan cannot be parsed twice', async () => {
    const m = scripted([text('banana'), text('still banana')]);
    const out = await runMachine('hello', toolMap(ok('list_queue')), m.call, 'qwen', ctrl());
    expect(out.kind).toBe('handoff');
  });

  it('carries the request ID on every state record', async () => {
    const m = scripted([plan({ intent: 'queue', steps: [{ tool: 'list_queue', args: {} }] }), text('Two items.')]);
    const seen: Array<{ state: string; requestId?: string }> = [];
    await withRequestId('req-abcdef12', () => runMachine('what is downloading', toolMap(ok('list_queue')), m.call, 'qwen', ctrl(), { onState: (e) => seen.push({ state: e.state, requestId: e.requestId }) }));
    expect(seen.map((s) => s.state)).toEqual(['plan', 'validate', 'act', 'check', 'report']);
    expect(seen.every((s) => s.requestId === 'req-abcdef12')).toBe(true);
  });

  it('stops without a final answer when the deadline has passed', async () => {
    const c = new AbortController();
    c.abort();
    const m = scripted([]);
    const out = await runMachine('what is downloading', toolMap(ok('list_queue')), m.call, 'qwen', c.signal);
    expect(out.kind).toBe('done');
    if (out.kind === 'done') expect(out.result.incomplete).toBe(true);
    expect(m.bodies.length).toBe(0);
  });
});

describe('intent table', () => {
  it('lists every read intent and handoff intent in ALL_INTENTS, so the schema and the table cannot drift', () => {
    for (const k of [...Object.keys(READ_INTENTS), ...HANDOFF_INTENTS, 'unclear']) expect(ALL_INTENTS as readonly string[]).toContain(k);
    expect(ALL_INTENTS.length as number).toBe(Object.keys(READ_INTENTS).length + HANDOFF_INTENTS.length + 1);
  });
  it('puts no write tool in any read intent', () => {
    for (const v of Object.values(READ_INTENTS)) expect(v.tools).not.toContain('request_action');
  });
});

describe('runMachine: review fixes', () => {
  it('turns a deadline that passes inside a model call into an incomplete answer, not a throw', async () => {
    const c = new AbortController();
    const call: CallModel = async () => { c.abort(); throw new Error('aborted'); };
    const out = await runMachine('what is downloading', toolMap(ok('list_queue')), call, 'qwen', c.signal);
    expect(out.kind).toBe('done');
    if (out.kind === 'done') { expect(out.result.incomplete).toBe(true); expect(out.result.answer).toContain('deadline'); }
  });
  it('stops waiting on a slow tool when the deadline passes', async () => {
    const c = new AbortController();
    const slow = tool('list_queue', () => new Promise(() => undefined));
    const m = scripted([plan({ intent: 'queue', steps: [{ tool: 'list_queue', args: {} }] })]);
    setTimeout(() => c.abort(), 20);
    const out = await runMachine('what is downloading', toolMap(slow), m.call, 'qwen', c.signal);
    expect(out.kind).toBe('done');
    if (out.kind === 'done') expect(out.result.incomplete).toBe(true);
  });
  it('writes fallback answers with plain words, not tool names, and lets the word choose through', async () => {
    const m = scripted([plan({ intent: 'queue', steps: [{ tool: 'list_queue', args: {} }] }), plan({ intent: 'queue', steps: [] }), text('Choose a quiet hour; the queue is empty.')]);
    const out = await runMachine('what is downloading', toolMap(fails('list_queue', 'HTTP 500')), m.call, 'qwen', new AbortController().signal);
    if (out.kind === 'done') expect(out.result.answer).toBe('Choose a quiet hour; the queue is empty.');
    const m2 = scripted([plan({ intent: 'queue', steps: [{ tool: 'list_queue', args: {} }] }), plan({ intent: 'queue', steps: [] }), text('Please use choose to pick.')]);
    const out2 = await runMachine('what is downloading', toolMap(fails('list_queue', 'HTTP 500')), m2.call, 'qwen', new AbortController().signal);
    if (out2.kind === 'done') { expect(out2.result.answer).toContain('list queue'); expect(out2.result.answer).not.toContain('list_queue'); }
  });
});

describe('runMachine: second review fixes', () => {
  it('keeps what ran when the deadline passes inside the report call', async () => {
    const c = new AbortController();
    let n = 0;
    const call: CallModel = async () => {
      n++;
      if (n === 1) return plan({ intent: 'queue', steps: [{ tool: 'list_queue', args: {} }] });
      c.abort();
      throw new Error('aborted');
    };
    const out = await runMachine('what is downloading', toolMap(ok('list_queue')), call, 'qwen', c.signal);
    if (out.kind !== 'done') throw new Error('expected done');
    expect(out.result.incomplete).toBe(true);
    expect(out.result.toolCalls.map((t) => t.name)).toEqual(['list_queue']);
    expect(out.result.answer).toContain('list queue');
  });
  it('does not run tools when the deadline passed during the plan call', async () => {
    const c = new AbortController();
    const call: CallModel = async () => { c.abort(); return plan({ intent: 'queue', steps: [{ tool: 'list_queue', args: {} }] }); };
    let ran = false;
    const out = await runMachine('what is downloading', toolMap(tool('list_queue', async () => { ran = true; return { source: 's', data: {} }; })), call, 'qwen', c.signal);
    expect(ran).toBe(false);
    if (out.kind === 'done') expect(out.result.incomplete).toBe(true);
  });
  it('strips an invented year even when the question holds another year, and marks a no-read answer incomplete', async () => {
    const v = validatePlan({ intent: 'status', title: 'The Runner 2019', steps: [] }, 'does The Runner exist, I saw it in 2023', new Set(['trace_request']));
    expect(v.plan.steps[0]?.args).toEqual({ title: 'The Runner' });
    const m = scripted([plan({ intent: 'status', steps: [] }), text('Nothing to report.')]);
    const out = await runMachine('where is it', toolMap(ok('trace_request')), m.call, 'qwen', new AbortController().signal);
    if (out.kind === 'done') expect(out.result.incomplete).toBe(true);
  });
});

describe('planOnly (shadow mode)', () => {
  it('returns the validated plan and runs no tool', async () => {
    const m = scripted([plan({ intent: 'missing', title: 'X', steps: [] })]);
    const r = await planOnly('why is X missing', ['ask_doctor', 'trace_request'], m.call, 'qwen', new AbortController().signal);
    expect(r?.intent).toBe('missing');
    expect(r?.tools).toEqual(['ask_doctor', 'trace_request']);
    expect(m.bodies.length).toBe(1);
  });
  it('returns null when the model gives no plan', async () => {
    const m = scripted([text('x')]);
    expect(await planOnly('hi', ['ask_doctor'], m.call, 'qwen', new AbortController().signal)).toBeNull();
  });
});

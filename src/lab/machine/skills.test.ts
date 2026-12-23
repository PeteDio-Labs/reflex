/** The gathered-skill loop and the alert skill: what code reads, what the model may say, and when the template answers. */
import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import type { CallModel, ModelResponse } from '../agent.js';
import { LabToolError, type LabTool } from '../tools/index.js';
import { createLabHandler } from '../server.js';
import { alertSkill, confirmedVmid, hostWordIn, vmidIn } from './alertSkill.js';
import { ALERT_CASES, ALERT_THRESHOLDS } from './replay/alertCases.js';
import { evaluateAlerts, runAlertReplay } from './replay/alertScore.js';
import { SKILLS, runSkill, unsupportedNumbers } from './skills.js';

const text = (t: string): ModelResponse => ({ content: [{ type: 'text', text: t }], stop_reason: 'end_turn' });
function model(replies: Array<ModelResponse | Error>) {
  const bodies: Array<Record<string, unknown>> = [];
  const call: CallModel = async (b) => {
    bodies.push(b);
    const r = replies[bodies.length - 1];
    if (!r) throw new Error('the script ran out of replies');
    if (r instanceof Error) throw r;
    return r;
  };
  return { call, bodies };
}
function tool(name: string, run: (input: Record<string, unknown>) => Promise<{ source: string; data: unknown }>, shape: z.ZodRawShape = {}): LabTool & { seen: Array<Record<string, unknown>> } {
  const seen: Array<Record<string, unknown>> = [];
  return { name, description: name, input: z.object(shape), run: async (i: Record<string, unknown>) => { seen.push(i); return run(i); }, seen } as LabTool & { seen: Array<Record<string, unknown>> };
}
const monitors = (n: number) => tool('check_monitors', async () => ({ source: `40 monitors from Uptime Kuma status page "lab", ${n} not up`, data: { monitors: Array.from({ length: n }, (_, i) => ({ name: `m${i}`, status: 'down' })) } }), { only: z.string() });
const guest = (status: string) => tool('get_guest', async (i) => ({ source: `guest ${String(i.vmid)} from Proxmox cluster/resources`, data: { vmid: i.vmid, name: 'plex-gpu', node: 'pve02', status } }), { vmid: z.number() });
const history = () => tool('get_git_history', async () => ({ source: '3 commits from petedio-iac at abc1234', data: { commits: [{ subject: 'Raise the plex-gpu memory limit' }] } }), { repo: z.string(), limit: z.number() });
const findHost = (rows: Array<[number, string]> = [[236, 'plex-gpu']]) => tool('find_host', async () => ({ source: '60 host notes and 34 inventory rows from the vault', data: { notes: [], inventory: rows.map(([vmid, name]) => ({ vmid, name })) } }), { query: z.string() });
const map = (...ts: LabTool[]) => new Map(ts.map((t) => [t.name, t] as const));
const DOWN = { monitor: 'plex-gpu 236', detail: 'connect ECONNREFUSED 192.168.50.236:32400' };

describe('the skill table', () => {
  it('lists the alert skill as gathered, with a switch, and its row matches the skill', () => {
    const row = SKILLS.find((s) => s.name === alertSkill.name);
    expect(row).toMatchObject({ kind: 'gathered', trigger: 'alert', switch: 'LAB_SKILL_ALERT' });
    expect(new Set(SKILLS.map((s) => s.name)).size).toBe(SKILLS.length);
    expect(new Set(SKILLS.map((s) => s.switch)).size).toBe(SKILLS.length);
  });
  it('gives the alert skill read tools only, and replay cases', () => {
    for (const t of alertSkill.allowed) expect(t).toMatch(/^(check|get|find)_/);
    expect(ALERT_CASES.length).toBeGreaterThanOrEqual(5);
  });
});

describe('unsupportedNumbers', () => {
  it('names a number the evidence does not hold and passes one it does', () => {
    expect(unsupportedNumbers('Guest 236 is stopped and 7 monitors are down', 'guest 236 status stopped, 3 not up')).toEqual(['7']);
    expect(unsupportedNumbers('Guest 236 is stopped', 'guest 236')).toEqual([]);
    expect(unsupportedNumbers('no numbers here', '')).toEqual([]);
  });
});

describe('alert skill: which guest a monitor names', () => {
  it('reads a three-digit VMID and nothing inside an address or a longer number', () => {
    expect(vmidIn('plex-gpu 236')).toBe(236);
    expect(vmidIn('Vault (223) health')).toBe(223);
    expect(vmidIn('192.168.50.236 ping')).toBeNull();
    expect(vmidIn('port 32400')).toBeNull();
    expect(vmidIn('pete-bot health')).toBeNull();
    expect(hostWordIn('pete-bot /health')).toBe('pete-bot');
    expect(hostWordIn('!!! 12')).toBeNull();
    expect(hostWordIn('Backup nightly')).toBeNull();
    expect(hostWordIn('HTTP plex')).toBeNull();
  });
  it('counts a guest only when the inventory confirms it', () => {
    const inv = { inventory: [{ vmid: 236, name: 'plex-gpu' }, { vmid: 104, name: 'sonarr' }, { vmid: 110, name: 'qbittorrent-vpn' }] };
    expect(confirmedVmid(inv, 236)).toBe(236);
    expect(confirmedVmid(inv, 443)).toBeNull();
    expect(confirmedVmid(inv, 'plex')).toBe(236);
    expect(confirmedVmid(inv, 'sonarr')).toBe(104);
    expect(confirmedVmid(inv, 'vpn')).toBeNull();
    expect(confirmedVmid({ inventory: [{ vmid: 236, name: 'plex-gpu' }, { vmid: 103, name: 'plex' }] }, 'plex')).toBeNull();
    expect(confirmedVmid({}, 236)).toBeNull();
  });
});

describe('runSkill with the alert skill', () => {
  it('reads the monitors, the changes and the named guest with arguments code wrote, and gives the model no tools', async () => {
    const m = model([text('{"act":true,"why":"Guest 236 is stopped, so Plex cannot answer.","step":"Start guest 236 from Proxmox."}')]);
    const g = guest('stopped');
    const h = history();
    const r = await runSkill(alertSkill, DOWN, map(monitors(1), g, h, findHost()), m.call, 'qwen');
    expect(r.by).toBe('model');
    expect(r.output?.step).toBe('Start guest 236 from Proxmox.');
    expect(g.seen).toEqual([{ vmid: 236 }]);
    expect(h.seen).toEqual([{ repo: 'petedio-iac', limit: 3 }]);
    expect(r.toolCalls.map((t) => t.name).sort()).toEqual(['check_monitors', 'find_host', 'get_git_history', 'get_guest']);
    expect(r.evidence).toContain('40 monitors from Uptime Kuma status page "lab", 1 not up');
    expect(m.bodies.length).toBe(1);
    expect(m.bodies[0]?.tools).toBeUndefined();
    expect(m.bodies[0]?.format).toEqual(alertSkill.schema);
    expect(r.evidence).toContain('guest 236 from Proxmox cluster/resources');
  });

  it('finds the guest through the vault when the name holds no VMID, and reads no guest when two hosts match', async () => {
    const g = guest('running');
    const one = await runSkill(alertSkill, { monitor: 'plex health', detail: 'timeout' }, map(monitors(1), g, history(), findHost([[236, 'plex-gpu']])), model([text('{"act":false,"why":"A brief blip.","step":""}')]).call, 'qwen');
    expect(g.seen).toEqual([{ vmid: 236 }]);
    expect(one.output?.act).toBe(false);
    const g2 = guest('running');
    await runSkill(alertSkill, { monitor: 'plex health', detail: 'timeout' }, map(monitors(1), g2, history(), findHost([[236, 'plex-gpu'], [103, 'plex']])), model([text('{"act":false,"why":"A brief blip.","step":""}')]).call, 'qwen');
    expect(g2.seen).toEqual([]);
    const g3 = guest('stopped');
    await runSkill(alertSkill, { monitor: 'HTTP 443 check', detail: 'timeout' }, map(monitors(1), g3, history(), findHost([[236, 'plex-gpu']])), model([text('{"act":false,"why":"A brief blip.","step":""}')]).call, 'qwen');
    expect(g3.seen).toEqual([]);
  });

  it('uses the template when the model writes a number the evidence does not hold', async () => {
    const m = model([text('{"act":true,"why":"12 monitors are down on pve02.","step":"Reboot pve02."}')]);
    const r = await runSkill(alertSkill, DOWN, map(monitors(1), guest('stopped'), history(), findHost()), m.call, 'qwen');
    expect(r.by).toBe('template');
    expect(r.output?.why).toBe('Proxmox reports guest 236 as stopped.');
    expect(r.notes.join(' ')).toContain('number');
  });

  it('uses the template when the model names a tool', async () => {
    const m = model([text('{"act":true,"why":"Guest 236 is stopped.","step":"Run get_guest again."}')]);
    const r = await runSkill(alertSkill, DOWN, map(monitors(1), guest('stopped'), history(), findHost()), m.call, 'qwen');
    expect(r.by).toBe('template');
  });

  it('retries one unparsed reply, then uses the template, and never makes a third call', async () => {
    const m = model([text('Sure, here you go'), text('still not json'), text('{"act":true,"why":"x","step":"y"}')]);
    const r = await runSkill(alertSkill, DOWN, map(monitors(4), guest('running'), history(), findHost()), m.call, 'qwen');
    expect(m.bodies.length).toBe(2);
    expect(r.by).toBe('template');
    expect(r.output?.why).toContain('4 monitors are not up');
  });

  it('answers from the template when the model is down', async () => {
    const r = await runSkill(alertSkill, DOWN, map(monitors(1), guest('stopped'), history(), findHost()), model([new Error('ollama unreachable')]).call, 'qwen');
    expect(r.by).toBe('template');
    expect(r.output?.act).toBe(true);
  });

  it('does not ask the model when no read succeeded, and says nothing', async () => {
    const dead = (n: string) => tool(n, async () => { throw new LabToolError('connect ECONNREFUSED 192.168.50.10:8006'); }, { only: z.string().optional(), vmid: z.number().optional(), repo: z.string().optional(), limit: z.number().optional(), query: z.string().optional() });
    const m = model([]);
    const r = await runSkill(alertSkill, DOWN, map(dead('check_monitors'), dead('find_host'), dead('get_git_history')), m.call, 'qwen');
    expect(m.bodies.length).toBe(0);
    expect(r).toMatchObject({ by: 'none', output: null });
    expect(r.evidence).toContain('could not read find host: refused');
    expect(JSON.stringify(r.evidence)).not.toContain('192.168');
  });

  it('shows the model a failed read as a class, never as the error text', async () => {
    const dead = tool('get_guest', async () => { throw new LabToolError('HTTP 401 from https://192.168.50.10:8006 token lab-agent@pve'); }, { vmid: z.number() });
    const m = model([text('{"act":true,"why":"The guest state could not be read.","step":"Check Proxmox access."}')]);
    await runSkill(alertSkill, DOWN, map(monitors(1), dead, history(), findHost()), m.call, 'qwen');
    const sent = JSON.stringify(m.bodies[0]);
    expect(sent).toContain('failed\\":\\"auth');
    expect(sent).not.toContain('lab-agent@pve');
  });

  it('refuses a read outside the skill row', async () => {
    const secret = tool('check_secrets', async () => ({ source: 's', data: {} }));
    const rogue = { ...alertSkill, gather: async (_i: unknown, read: Parameters<typeof alertSkill.gather>[1]) => { await read('check_secrets', {}); } };
    const r = await runSkill(rogue, DOWN, map(secret), model([]).call, 'qwen');
    expect(secret.seen).toEqual([]);
    expect(r.toolCalls).toEqual([{ name: 'check_secrets', ok: false }]);
  });

  it('scores the replay set: a model that answers well passes, and one that invents numbers fails the kept rate', async () => {
    const always: CallModel = async () => text('{"act":true,"why":"The evidence points at this service.","step":"Check the service first."}');
    const good: CallModel = async (body) => (/restarting|backup window/.test(JSON.stringify(body.messages)) ? text('{"act":false,"why":"It heals itself.","step":""}') : always(body));
    const e = evaluateAlerts(await runAlertReplay(ALERT_CASES, good, 'm'), ALERT_THRESHOLDS);
    expect(e.examined).toBe(ALERT_CASES.length);
    expect(e.pass).toBe(true);
    // A model that says act for everything must not pass: two cases need no action.
    const lazy = evaluateAlerts(await runAlertReplay(ALERT_CASES, always, 'm'), ALERT_THRESHOLDS);
    expect(lazy.failures.join(' ')).toContain('act accuracy');
    const liar: CallModel = async () => text('{"act":true,"why":"987654 monitors are down.","step":"Check it."}');
    const bad = evaluateAlerts(await runAlertReplay(ALERT_CASES, liar, 'm'), ALERT_THRESHOLDS);
    expect(bad.pass).toBe(false);
    expect(bad.failures.join(' ')).toContain('kept');
    expect(evaluateAlerts([], ALERT_THRESHOLDS).pass).toBe(false);
  });
});

describe('POST /v1/skill/alert', () => {
  const ASK = 'a'.repeat(40);
  const post = (h: (r: Request) => Promise<Response>, body: unknown, token = ASK) =>
    h(new Request('http://x/v1/skill/alert', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  const make = (mode: 'off' | 'on' | undefined, m: ReturnType<typeof model>, logs: Array<[string, unknown]> = []) =>
    createLabHandler({ askToken: ASK, tools: map(monitors(1), guest('stopped'), history(), findHost()), callModel: m.call, model: 'm', checks: {}, ...(mode ? { skillAlert: mode } : {}), log: (msg, f) => logs.push([msg, f]) });

  it('answers 404 while the skill is off or unset, so Reflex keeps plain triage', async () => {
    expect((await post(make('off', model([])), DOWN)).status).toBe(404);
    expect((await post(make(undefined, model([])), DOWN)).status).toBe(404);
  });
  it('refuses a wrong bearer and a malformed body', async () => {
    expect((await post(make('on', model([])), DOWN, 'b'.repeat(40))).status).toBe(401);
    expect((await post(make('on', model([])), { monitor: '', detail: 'x' })).status).toBe(400);
    expect((await post(make('on', model([])), { ...DOWN, extra: 1 })).status).toBe(400);
  });
  it('returns the hint, who wrote it and what was read, and logs no monitor name or model text', async () => {
    const logs: Array<[string, unknown]> = [];
    const res = await post(make('on', model([text('{"act":true,"why":"Guest 236 is stopped.","step":"Start guest 236."}')]), logs), DOWN);
    const body = (await res.json()) as { result: { step: string }; by: string; evidence: string[]; examined: number };
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ by: 'model', examined: 4, result: { step: 'Start guest 236.' } });
    expect(body.evidence.length).toBe(4);
    const journal = JSON.stringify(logs);
    expect(journal).toContain('skill alert answered');
    expect(journal).not.toContain('plex-gpu 236');
    expect(journal).not.toContain('Start guest');
  });
});

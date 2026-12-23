/** The scene skill: the closed public spec, where a change lands, and the route. */
import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import type { CallModel } from '../agent.js';
import { createLabHandler } from '../server.js';
import { LabToolError, type LabTool } from '../tools/index.js';
import { SCENE_CASES, SCENE_THRESHOLDS } from './replay/sceneCases.js';
import { evaluateScenes, feedFixture, runSceneReplay, sceneBase } from './replay/sceneScore.js';
import { assembleScene, ruleTarget, sceneSkill } from './sceneSkill.js';
import { PublicSpec } from './sceneSpec.js';
import { SKILLS, runSkill } from './skills.js';

const reply = (t: string): CallModel => async () => ({ content: [{ type: 'text', text: t }], stop_reason: 'end_turn' });
const nodeOn = (layer: string) => sceneBase().nodes.find((n) => n.layer === layer)!.id;
const CASE = {
  why: 'canary',
  changes: [
    { repo: 'reflex', title: 'Point vault-223 at 192.168.50.223:8200', layers: ['observability' as const] },
    { repo: 'petedio-iac', title: 'Second change', layers: ['platform' as const] },
  ],
};
const run = async (call: CallModel, tools = feedFixture(CASE)) => {
  const input = { spec: sceneBase(), sinceDays: 3 };
  const r = await runSkill(sceneSkill, input, tools, call, 'm');
  return { r, scene: assembleScene(input, r.reads, r) };
};

describe('the public scene spec', () => {
  it('accepts the build of the lab-scene fixture', () => {
    expect(sceneBase().nodes.length).toBeGreaterThan(0);
  });
  it('refuses free text, a private field, an unnumbered id and an unknown key', () => {
    const [first, ...rest] = sceneBase().nodes;
    const bad: unknown[] = [
      { ...sceneBase(), title: 'vault-223' },
      { ...sceneBase(), tier: 'private' },
      { ...sceneBase(), url: 'x' },
      { ...sceneBase(), nodes: [{ ...first, label: 'pve01' }, ...rest] },
      { ...sceneBase(), nodes: [{ ...first, vmid: 223 }, ...rest] },
      { ...sceneBase(), nodes: [{ ...first, id: 'g223' }, ...rest] },
      { ...sceneBase(), events: [{ id: 'e1', target: 'g99', kind: 'pr', change_id: 'CHG-0003', at: '2026-12-22T12:00:00Z', label: 'Pull request' }] },
      { ...sceneBase(), events: [{ id: 'e1', target: 'g1', kind: 'pr', change_id: 'CHG-0003', at: '2026-02-30T12:00:00Z', label: 'Pull request' }] },
    ];
    for (const spec of bad) expect(PublicSpec.safeParse(spec).success).toBe(false);
  });
});

describe('the scene skill', () => {
  it('has a row with a switch and reads the change feed only', () => {
    expect(SKILLS.find((s) => s.name === 'scene')).toMatchObject({ kind: 'gathered', switch: 'LAB_SKILL_SCENE' });
    expect(sceneSkill.allowed).toEqual(['what_changed']);
  });
  it('places a change where the model says, and by rule where the model names no node', async () => {
    const { r, scene } = await run(reply(`{"events":[{"ref":1,"node":"${nodeOn('data')}"},{"ref":2,"node":"g99"}]}`));
    expect(r.by).toBe('model');
    expect(scene!.placed).toEqual({ model: 1, rule: 1 });
    expect(scene!.spec.events.map((e) => e.target)).toEqual([nodeOn('data'), nodeOn('platform')]);
    expect(scene!.spec.title).toBe('The lab, by layer and change');
  });
  it('keeps a PR title out of the spec', async () => {
    const { scene } = await run(reply('not json'));
    const text = JSON.stringify(scene!.spec);
    for (const canary of ['192.168', '8200', 'vault-223', 'Second change']) expect(text).not.toContain(canary);
    expect(scene!.spec.events.length).toBe(2);
    expect(scene!.placed).toEqual({ model: 0, rule: 2 });
  });
  it('places by rule when the model is down', async () => {
    const { r, scene } = await run(async () => { throw new Error('down'); });
    expect(r.by).toBe('template');
    expect(scene!.spec.events[0]!.target).toBe(ruleTarget(sceneBase(), { repo: 'reflex' }));
  });
  it('asks no model and adds no event when no change can be shown', async () => {
    const solo: LabTool = { name: 'what_changed', description: '', input: z.object({ since_days: z.number(), limit: z.number(), tagged: z.boolean() }), run: async () => ({ source: 's', data: { events_read: 1, changes: [{ changeId: 'CHG-0003', at: '2026-02-30T00:00:00Z' }] } }) };
    const { r, scene } = await run(async () => { throw new Error('asked'); }, new Map([[solo.name, solo]]));
    expect(r.modelCalls).toBe(0);
    expect(scene).toMatchObject({ read: 1, skipped: 1, spec: { events: [] } });
  });
  it('gives no spec when the feed holds no event at all', async () => {
    const empty: LabTool = { name: 'what_changed', description: '', input: z.object({ since_days: z.number(), limit: z.number(), tagged: z.boolean() }), run: async () => ({ source: 's', data: { events_read: 0, changes: [] } }) };
    expect((await run(reply('{}'), new Map([[empty.name, empty]]))).scene).toBeNull();
  });
  it('gives no spec when the feed cannot be read', async () => {
    const down: LabTool = { name: 'what_changed', description: '', input: z.object({ since_days: z.number(), limit: z.number(), tagged: z.boolean() }), run: async () => { throw new LabToolError('connection refused'); } };
    expect((await run(reply('{}'), new Map([[down.name, down]]))).scene).toBeNull();
  });
});

describe('POST /v1/skill/scene', () => {
  const handler = (over: Partial<Parameters<typeof createLabHandler>[0]> = {}) =>
    createLabHandler({ askToken: 't'.repeat(32), tools: new Map(), callModel: reply('x'), model: 'm', checks: {}, skillScene: 'on', sceneTools: feedFixture(CASE), ...over });
  const post = (body: unknown, token = 't'.repeat(32)) =>
    new Request('http://x/v1/skill/scene', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });

  it('answers 404 while off and 401 without the bearer', async () => {
    expect((await handler({ skillScene: 'off' })(post({ spec: sceneBase() }))).status).toBe(404);
    expect((await handler()(post({ spec: sceneBase() }, 'wrong'))).status).toBe(401);
  });
  it('refuses a private spec without echoing it', async () => {
    const res = await handler()(post({ spec: { ...sceneBase(), tier: 'private', title: 'secret-host' } }));
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain('secret-host');
  });
  it('returns a checked spec with what it examined', async () => {
    const res = await handler()(post({ spec: sceneBase() }));
    const body = (await res.json()) as { spec: unknown; read: number; examined: number };
    expect(res.status).toBe(200);
    expect(PublicSpec.safeParse(body.spec).success).toBe(true);
    expect(body).toMatchObject({ read: 2, examined: 1 });
  });
});

describe('the scene replay', () => {
  it('passes a model that places each change well and fails one that does not parse', async () => {
    let i = 0;
    const good: CallModel = async () => {
      const c = SCENE_CASES[i++]!;
      return { content: [{ type: 'text', text: JSON.stringify({ events: c.changes.map((x, n) => ({ ref: n + 1, node: nodeOn(x.layers[0]!) })) }) }], stop_reason: 'end_turn' };
    };
    const layers = new Set(sceneBase().nodes.map((n) => n.layer));
    expect(SCENE_CASES.flatMap((c) => c.changes).every((x) => x.layers.some((l) => layers.has(l)))).toBe(true);
    expect(evaluateScenes(await runSceneReplay(SCENE_CASES, good, 'm'), SCENE_THRESHOLDS).pass).toBe(true);
    expect(evaluateScenes(await runSceneReplay(SCENE_CASES, reply('no'), 'm'), SCENE_THRESHOLDS).pass).toBe(false);
    expect(evaluateScenes([], SCENE_THRESHOLDS).pass).toBe(false);
  });
});

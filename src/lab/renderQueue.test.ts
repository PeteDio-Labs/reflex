/** The render queue: what gets in, who may pull it, and the two ways in. */
import { describe, expect, it } from 'bun:test';
import { sceneBase, feedFixture } from './machine/replay/sceneScore.js';
import { createRenderHandler, RENDER_QUEUE_MAX, RenderQueue } from './renderQueue.js';
import { createLabHandler } from './server.js';
import { renderSceneTool } from './tools/renderScene.js';
import { callTool, inputJsonSchema } from './tools/types.js';

const PEER = '192.168.50.182';
const req = (method: string, path: string) => new Request(`http://x${path}`, { method });

describe('the render queue', () => {
  it('takes a public spec only, gives a job id the worker accepts, and stops at its limit', () => {
    const q = new RenderQueue(() => new Date('2026-12-23T05:00:00Z'));
    expect(() => q.add({ ...sceneBase(), title: 'vault-223' })).toThrow();
    expect(q.size).toBe(0);
    for (let i = 0; i < RENDER_QUEUE_MAX; i++) expect(q.add(sceneBase())).toMatch(/^s-20261223050000-[0-9a-f]{8}$/);
    expect(q.add(sceneBase())).toBeNull();
  });
  it('gives the oldest job to the one peer, and drops it only when taken', async () => {
    const q = new RenderQueue();
    const handle = createRenderHandler({ queue: q, allowedPeer: PEER });
    expect((await handle(req('GET', '/v1/render/next'), PEER)).status).toBe(204);
    const id = q.add(sceneBase())!;
    expect((await handle(req('GET', '/v1/render/next'), '192.168.50.9')).status).toBe(403);
    expect((await handle(req('POST', `/v1/render/taken/${id}`), undefined)).status).toBe(403);
    const next = await handle(req('GET', '/v1/render/next'), `::ffff:${PEER}`);
    expect(await next.json()).toMatchObject({ id, spec: { tier: 'public' } });
    expect(q.size).toBe(1);
    expect((await handle(req('POST', `/v1/render/taken/${id}`), PEER)).status).toBe(200);
    expect((await handle(req('POST', `/v1/render/taken/${id}`), PEER)).status).toBe(404);
    expect(q.size).toBe(0);
  });
});

describe('render_scene', () => {
  it('advertises a spec that may hold any key', () => {
    const schema = inputJsonSchema(renderSceneTool(new RenderQueue()).input) as { properties: { spec: Record<string, unknown> } };
    expect(schema.properties.spec.additionalProperties).toBeUndefined();
  });
  it('queues a good spec and refuses a bad one without echoing it', async () => {
    const q = new RenderQueue();
    const tool = renderSceneTool(q);
    expect((await callTool(tool, { spec: sceneBase() })).ok).toBe(true);
    const bad = await callTool(tool, { spec: { ...sceneBase(), tier: 'private', title: 'secret-host' } });
    expect(bad.ok).toBe(false);
    expect(JSON.stringify(bad)).not.toContain('secret-host');
    expect(q.size).toBe(1);
  });
});

describe('the scene skill route with render', () => {
  const token = 't'.repeat(32);
  const handler = (renderQueue?: RenderQueue) =>
    createLabHandler({
      askToken: token, tools: new Map(), model: 'm', checks: {}, skillScene: 'on', renderQueue,
      callModel: async () => ({ content: [{ type: 'text', text: 'x' }], stop_reason: 'end_turn' }),
      sceneTools: feedFixture({ why: 'w', changes: [{ repo: 'reflex', title: 'T', layers: ['observability'] }] }),
    });
  const post = () => new Request('http://x/v1/skill/scene', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ spec: sceneBase(), render: true }) });

  it('queues the finished spec', async () => {
    const q = new RenderQueue();
    const body = (await (await handler(q)(post())).json()) as { job: string };
    expect(q.next()).toMatchObject({ id: body.job, spec: { events: [{ id: 'e1' }] } });
  });
  it('says so, before any read, when the queue is off or full', async () => {
    expect((await handler()(post())).status).toBe(409);
    const q = new RenderQueue();
    for (let i = 0; i < RENDER_QUEUE_MAX; i++) q.add(sceneBase());
    expect((await handler(q)(post())).status).toBe(429);
  });
});

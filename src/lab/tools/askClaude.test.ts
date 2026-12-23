import { describe, expect, it } from 'bun:test';
import { inputJsonSchema } from 'petedio-mcp-kit';
import { askClaudeTool, BATCH_RATE_MAX, claudeBatchReadTool, claudeBatchSubmitTool, claudeUsageTool, MAX_IN_FLIGHT, RATE_MAX } from './askClaude.js';

const gw = { url: 'http://127.0.0.1:3100', token: 'tok' };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });

describe('ask_claude', () => {
  it('asks the gateway as the chosen hosted provider, with the caller and bearer', async () => {
    let seen: { url: string; init?: RequestInit } | undefined;
    const t = askClaudeTool(gw, { fetch: (async (url: string, init?: RequestInit) => ((seen = { url, init }), json({ text: ' judged ' }))) as unknown as typeof fetch });
    const out = await t.run({ provider: 'sonnet', prompt: 'p' });
    expect(seen!.url).toBe('http://127.0.0.1:3100/v1/ask');
    expect((seen!.init!.headers as Record<string, string>).authorization).toBe('Bearer tok');
    expect(JSON.parse(String(seen!.init!.body))).toMatchObject({ caller: 'mcp-ask-claude', provider: 'sonnet', prompt: 'p', priority: 7 });
    expect((out.data as { text: string }).text).toBe('judged');
    expect(out.source).toContain(`1 of ${RATE_MAX}`);
  });

  it('reports a cap refusal without echoing the prompt', async () => {
    const t = askClaudeTool(gw, { fetch: (async () => json({ ok: false, record: { result: 'budget_blocked', error: 'hosted spend reached the $50 monthly cap' } }, 429)) as unknown as typeof fetch });
    await expect(t.run({ provider: 'haiku', prompt: 'secret-ish text' })).rejects.toThrow('result budget_blocked');
  });

  it('limits calls in flight', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const t = askClaudeTool(gw, { fetch: (async () => (await gate, json({ text: 'x' }))) as unknown as typeof fetch });
    const held = Array.from({ length: MAX_IN_FLIGHT }, () => t.run({ provider: 'haiku', prompt: 'p' }));
    await expect(t.run({ provider: 'haiku', prompt: 'p' })).rejects.toThrow('in flight');
    release();
    await Promise.all(held);
  });

  it('has inputs the MCP kit can turn into a JSON Schema, and refuses unknown keys', () => {
    for (const t of [askClaudeTool(gw), claudeBatchSubmitTool(gw), claudeBatchReadTool(gw)]) expect(inputJsonSchema(t.input)).toBeTruthy();
    expect(askClaudeTool(gw).input.safeParse({ prompt: 'x', model: 'opus' }).success).toBe(false);
    expect(claudeBatchSubmitTool(gw).input.safeParse({ requests: [] }).success).toBe(false);
  });
});

describe('claude batch tools', () => {
  it('submits to /v1/batch and returns the batch id', async () => {
    let seen: { url: string; body: Record<string, unknown> } | undefined;
    const t = claudeBatchSubmitTool(gw, { fetch: (async (url: string, init?: RequestInit) => ((seen = { url, body: JSON.parse(String(init!.body)) }), json({ ok: true, batchId: 'msgbatch_1', processing: 'in_progress' }, 202))) as unknown as typeof fetch });
    const out = await t.run({ provider: 'haiku', requests: [{ id: 'a', prompt: 'p' }] });
    expect(seen!.url).toBe('http://127.0.0.1:3100/v1/batch');
    expect(seen!.body).toMatchObject({ caller: 'mcp-claude-batch', provider: 'haiku' });
    expect(out.data).toMatchObject({ batchId: 'msgbatch_1' });
  });

  it('reads a running batch, then an ended one with its answers', async () => {
    const urls: string[] = [];
    let ended = false;
    const t = claudeBatchReadTool(gw, { fetch: (async (url: string) => (urls.push(url), ended ? json({ processing: 'ended', counts: { succeeded: 1 }, results: [{ id: 'a', ok: true, text: 'yes', record: { x: 1 } }] }) : json({ processing: 'in_progress', counts: {} }))) as unknown as typeof fetch });
    const run1 = await t.run({ batchId: 'msgbatch_1', provider: 'haiku' });
    expect(run1.source).toContain('still running');
    ended = true;
    const run2 = await t.run({ batchId: 'msgbatch_1', provider: 'haiku' });
    expect(run2.data).toMatchObject({ status: 'ended', results: [{ id: 'a', ok: true, text: 'yes' }] });
    expect(JSON.stringify(run2.data)).not.toContain('record');
    expect(urls[0]).toContain('caller=mcp-claude-batch&provider=haiku');
  });
});

describe('claude batch limits', () => {
  it('refuses a batch id made of dots, so the read cannot leave /v1/batch/', () => {
    const t = claudeBatchReadTool(gw);
    expect(t.input.safeParse({ batchId: '..' }).success).toBe(false);
    expect(t.input.safeParse({ batchId: '.hidden' }).success).toBe(false);
    expect(t.input.safeParse({ batchId: 'msgbatch_01AbC' }).success).toBe(true);
  });

  it('limits batches an hour', async () => {
    const t = claudeBatchSubmitTool(gw, { fetch: (async () => json({ batchId: 'b', processing: 'in_progress' }, 202)) as unknown as typeof fetch });
    for (let i = 0; i < BATCH_RATE_MAX; i++) await t.run({ provider: 'haiku', requests: [{ id: 'a', prompt: 'p' }] });
    await expect(t.run({ provider: 'haiku', requests: [{ id: 'a', prompt: 'p' }] })).rejects.toThrow('batches an hour');
  });
});

describe('claude_usage', () => {
  it('returns the totals from /v1/usage, and fails on a reply without them', async () => {
    let url = '';
    const t = claudeUsageTool(gw, { fetch: (async (u: string) => ((url = u), json({ month: '2026-12', capUsd: 50, hostedSpendUsd: 1.5, remainingUsd: 48.5 }))) as unknown as typeof fetch });
    const out = await t.run({});
    expect(url).toBe('http://127.0.0.1:3100/v1/usage');
    expect(out.data).toMatchObject({ remainingUsd: 48.5 });
    const bad = claudeUsageTool(gw, { fetch: (async () => json({})) as unknown as typeof fetch });
    await expect(bad.run({})).rejects.toThrow('no totals');
  });
});

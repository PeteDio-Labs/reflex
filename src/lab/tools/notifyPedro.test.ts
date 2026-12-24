import { describe, expect, test } from 'bun:test';
import { MAX_PINGS_PER_HOUR, notifyPedroTool, postUrlFrom } from './notifyPedro.js';

const TOKEN = 'tok-' + 'x'.repeat(30);
const URL = 'http://127.0.0.1:3015/v1/notify';

function fake(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe('notify_pedro', () => {
  test('derives the post URL from the notify URL', () => {
    expect(postUrlFrom(URL)).toBe('http://127.0.0.1:3015/v1/post');
    expect(() => postUrlFrom('http://127.0.0.1:3015/other')).toThrow(/must end in/);
  });

  test('posts at page severity with the bearer, and returns the AL ref', async () => {
    const { f, calls } = fake(200, { ok: true, id: 'AL-7K3F9', outcome: 'posted' });
    const tool = notifyPedroTool(URL, TOKEN, f);
    const out = await tool.run({ pedro_does: 'tap the run', message: 'Test ping', key: 'test-ping' });
    expect(out.data).toMatchObject({ id: 'AL-7K3F9', outcome: 'posted', reached: true });
    expect(calls[0]!.url).toBe('http://127.0.0.1:3015/v1/post');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ from: 'Claude via lab MCP', message: 'Test ping\n-# You: tap the run', severity: 'page', bot: 'synapse', key: 'test-ping' });
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  });

  test('refuses a call that names nothing for Pedro to do, and sends nothing', async () => {
    const { f, calls } = fake(200, { ok: true, id: 'AL-NNNNN', outcome: 'posted' });
    const tool = notifyPedroTool(URL, TOKEN, f);
    for (const none of ['none', '(none)', '**Nothing**', 'n/a.', 'status only', 'No action needed', 'FYI', 'tbd', 'Otto does it', 'the thread resets it']) {
      await expect(tool.run({ pedro_does: none, message: 'Otto finished the install' })).rejects.toThrow(/thread|journal bus/);
    }
    expect(calls.length).toBe(0);
  });

  test('lets a real step through that starts with a word on the refusal list', async () => {
    const { f, calls } = fake(200, { ok: true, id: 'AL-RRRRR', outcome: 'posted' });
    const tool = notifyPedroTool(URL, TOKEN, f);
    for (const ok of ['none of the runs passed, tap re-run', 'status page token: reset it', 'info needed: pick A or B', 'no action from Otto, but tap lab-write']) {
      await tool.run({ pedro_does: ok, message: `case ${ok}` });
    }
    expect(calls.length).toBe(4);
  });

  test('a call with no pedro_does fails the input check', () => {
    const t = notifyPedroTool(URL, TOKEN, fake(200, {}).f);
    expect(t.input.safeParse({ message: 'x' }).success).toBe(false);
  });

  test('a repeat does not use up one of the hour\'s pings', async () => {
    const { f } = fake(200, { ok: true, id: 'AL-PPPPP', outcome: 'repeat' });
    const tool = notifyPedroTool(URL, TOKEN, f);
    for (let i = 0; i < MAX_PINGS_PER_HOUR + 2; i++) await tool.run({ pedro_does: 'tap the run', message: 'same' });
  });

  test('the key follows the ask: same message, different action is a different ping', async () => {
    const { f, calls } = fake(200, { ok: true, id: 'AL-AAAAA', outcome: 'posted' });
    const tool = notifyPedroTool(URL, TOKEN, f);
    await tool.run({ pedro_does: 'tap the run', message: 'Run 5 waits' });
    await tool.run({ pedro_does: 'cancel the run', message: 'Run 5 waits' });
    const keys = calls.map((c) => (JSON.parse(c.init.body as string) as { key: string }).key);
    expect(keys[0]).not.toBe(keys[1]);
  });

  test('the same text without a key is keyed on the text, so it reaches Pedro once', async () => {
    const { f, calls } = fake(200, { ok: true, id: 'AL-KKKKK', outcome: 'posted' });
    const tool = notifyPedroTool(URL, TOKEN, f);
    await tool.run({ pedro_does: 'tap the run', message: 'Tap run 5' });
    await tool.run({ pedro_does: 'tap the run', message: ' tap RUN 5 ' });
    await tool.run({ pedro_does: 'tap the run', message: 'Tap run 6' });
    const keys = calls.map((c) => (JSON.parse(c.init.body as string) as { key: string }).key);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(keys[0]).toMatch(/^[0-9a-f]{24}$/);
  });

  test('a repeat is reported as not reached', async () => {
    const { f } = fake(200, { ok: true, id: 'AL-AAAAA', outcome: 'repeat' });
    const out = await notifyPedroTool(URL, TOKEN, f).run({ pedro_does: 'tap the run', message: 'again', key: 'k' });
    expect(out.data).toMatchObject({ outcome: 'repeat', reached: false });
  });

  test('a refused bearer, a failed delivery and a bodyless answer are errors, never a success', async () => {
    await expect(notifyPedroTool(URL, TOKEN, fake(401, { error: 'unauthorized' }).f).run({ pedro_does: 'tap the run', message: 'x' })).rejects.toThrow(/401/);
    await expect(notifyPedroTool(URL, TOKEN, fake(502, { id: 'AL-BBBBB', outcome: 'failed' }).f).run({ pedro_does: 'tap the run', message: 'x' })).rejects.toThrow(/not reached/);
    await expect(notifyPedroTool(URL, TOKEN, fake(200, { ok: true }).f).run({ pedro_does: 'tap the run', message: 'x' })).rejects.toThrow(/not confirmed/);
  });

  test('an unreachable hub is an error that carries no token or message text', async () => {
    const f = (async () => {
      throw new Error(`connect failed ${TOKEN}`);
    }) as unknown as typeof fetch;
    const err = await notifyPedroTool(URL, TOKEN, f).run({ pedro_does: 'tap the run', message: 'secret-ish text' }).catch((e: Error) => e);
    expect((err as Error).message).not.toContain(TOKEN);
    expect((err as Error).message).not.toContain('secret-ish');
  });

  test('caps pings per hour, then lets one through when the hour passes', async () => {
    const { f, calls } = fake(200, { ok: true, id: 'AL-CCCCC', outcome: 'posted' });
    let t = 0;
    const tool = notifyPedroTool(URL, TOKEN, f, () => t);
    for (let i = 0; i < MAX_PINGS_PER_HOUR; i++) await tool.run({ pedro_does: 'tap the run', message: `m${i}` });
    await expect(tool.run({ pedro_does: 'tap the run', message: 'one more' })).rejects.toThrow(/pings an hour/);
    expect(calls.length).toBe(MAX_PINGS_PER_HOUR);
    t = 3_600_001;
    await tool.run({ pedro_does: 'tap the run', message: 'later' });
    expect(calls.length).toBe(MAX_PINGS_PER_HOUR + 1);
  });

  test('masks a secret-looking string in the message before it is sent', async () => {
    const { f, calls } = fake(200, { ok: true, id: 'AL-DDDDD', outcome: 'posted' });
    const secret = 'ghp_' + 'a'.repeat(36);
    await notifyPedroTool(URL, TOKEN, f).run({ pedro_does: 'tap the run', message: `token ${secret} leaked` });
    expect(calls[0]!.init.body as string).not.toContain(secret);
  });

  test('a bad payload answer is an error that says Pedro was not reached', async () => {
    await expect(notifyPedroTool(URL, TOKEN, fake(400, { error: 'bad payload' }).f).run({ pedro_does: 'tap the run', message: 'x' })).rejects.toThrow(/400/);
  });

  test('is a write-tier tool', () => {
    expect(notifyPedroTool(URL, TOKEN).readOnly).toBe(false);
  });

  test('forwards actions, redacts their labels, and rejects duplicates and a fifth button', async () => {
    const { f, calls } = fake(200, { ok: true, id: 'AL-7K3F9', outcome: 'posted' });
    const tool = notifyPedroTool(URL, TOKEN, f);
    await tool.run({ pedro_does: 'tap Go or Stop', message: 'Deploy?', actions: [{ id: 'go', label: 'Go' }, { id: 'stop', label: `Stop ${TOKEN}` }] });
    const sent = JSON.parse(calls[0]!.init.body as string) as { actions: { id: string; label: string }[] };
    expect(sent.actions.map((a) => a.id)).toEqual(['go', 'stop']);
    expect((sent as unknown as { bot: string }).bot).toBe('synapse');
    expect(JSON.stringify(sent)).not.toContain(TOKEN);
    await expect(tool.run({ pedro_does: 'tap one', message: 'x', actions: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] })).rejects.toThrow(/unique/);
    expect(tool.input.safeParse({ pedro_does: 'tap one', message: 'x', actions: Array.from({ length: 5 }, (_, i) => ({ id: `a${i}`, label: 'L' })) }).success).toBe(false);
    expect(tool.description).toMatch(/get_alert/);
  });
});

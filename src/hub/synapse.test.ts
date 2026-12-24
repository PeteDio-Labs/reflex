import { describe, expect, test } from 'bun:test';
import { synapsePoster, SynapseError } from './synapse.js';

const TOKEN = 'syn-' + 'x'.repeat(40);
const OWNER = '1234567890';

function fakeDiscord(opts: { openStatus?: number; sendStatus?: number; code?: number } = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith('/users/@me/channels')) {
      return new Response(JSON.stringify(opts.openStatus && opts.openStatus >= 400 ? { code: opts.code, message: 'secret text' } : { id: 'chan1' }), { status: opts.openStatus ?? 200 });
    }
    return new Response(JSON.stringify(opts.sendStatus && opts.sendStatus >= 400 ? { code: opts.code, message: 'secret text' } : { id: 'msg1' }), { status: opts.sendStatus ?? 200 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe('the Synapse poster', () => {
  test('opens the DM once, then sends with the bot token and no mentions', async () => {
    const { f, calls } = fakeDiscord();
    const p = synapsePoster(TOKEN, OWNER, f);
    expect(await p.post('hello @everyone')).toEqual({ messageId: 'msg1' });
    await p.post('again');
    expect(calls.map((c) => c.url)).toEqual([
      'https://discord.com/api/v10/users/@me/channels',
      'https://discord.com/api/v10/channels/chan1/messages',
      'https://discord.com/api/v10/channels/chan1/messages',
    ]);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ recipient_id: OWNER });
    expect((calls[1]!.init.headers as Record<string, string>).authorization).toBe(`Bot ${TOKEN}`);
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ content: 'hello @everyone', allowed_mentions: { parse: [] } });
  });

  test('a refusal carries the status and the Discord code, never the token or the body text', async () => {
    const { f } = fakeDiscord({ sendStatus: 403, code: 50007 });
    const err = await synapsePoster(TOKEN, OWNER, f).post('x').catch((e: Error) => e);
    expect(err).toBeInstanceOf(SynapseError);
    expect((err as SynapseError).message).toBe('Synapse send answered HTTP 403, Discord code 50007');
    expect((err as Error).message).not.toContain(TOKEN);
    expect((err as Error).message).not.toContain('secret text');
  });

  test('a failed open is an error, and the next post tries to open again', async () => {
    const calls: string[] = [];
    let n = 0;
    const f = (async (url: string) => {
      calls.push(url);
      if (url.endsWith('/users/@me/channels') && n++ === 0) return new Response('{}', { status: 401 });
      return new Response(JSON.stringify({ id: 'ok1' }), { status: 200 });
    }) as unknown as typeof fetch;
    const p = synapsePoster(TOKEN, OWNER, f);
    await expect(p.post('x')).rejects.toThrow(/open DM answered HTTP 401/);
    expect(await p.post('y')).toEqual({ messageId: 'ok1' });
  });

  test('a refused send forgets the channel, so the next post opens the DM again', async () => {
    const calls: string[] = [];
    let sends = 0;
    const f = (async (url: string) => {
      calls.push(url);
      if (url.endsWith('/users/@me/channels')) return new Response(JSON.stringify({ id: `chan${calls.length}` }), { status: 200 });
      return sends++ === 0 ? new Response(JSON.stringify({ code: 10003 }), { status: 404 }) : new Response(JSON.stringify({ id: 'm9' }), { status: 200 });
    }) as unknown as typeof fetch;
    const p = synapsePoster(TOKEN, OWNER, f);
    await expect(p.post('x')).rejects.toThrow(/HTTP 404, Discord code 10003/);
    expect(await p.post('y')).toEqual({ messageId: 'm9' });
    expect(calls.filter((u) => u.endsWith('/users/@me/channels')).length).toBe(2);
  });

  test('sends quick-action and link buttons as Discord components', async () => {
    const { f, calls } = fakeDiscord();
    const p = synapsePoster(TOKEN, OWNER, f, () => true);
    await p.post('pick', { alertId: 'AL-ABCDE', actions: [{ id: 'go', label: 'Go' }], taps: [{ label: 'Open', url: 'https://example.com' }] });
    expect(p.takesActions?.()).toBe(true);
    expect((JSON.parse(calls[1]!.init.body as string) as { components: unknown }).components).toEqual([
      { type: 1, components: [{ type: 2, style: 2, label: 'Go', custom_id: 'hub:AL-ABCDE:go' }] },
      { type: 1, components: [{ type: 2, style: 5, label: 'Open', url: 'https://example.com' }] },
    ]);
  });
});

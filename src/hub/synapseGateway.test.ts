import { describe, expect, test } from 'bun:test';
import { Status, type Client, type Interaction } from 'discord.js';
import { startSynapseGateway } from './synapseGateway.js';

function fakeClient(opts: { endpoint?: string; loginFails?: boolean; fetchFails?: boolean } = {}) {
  const on = new Map<string, (arg?: unknown) => void>();
  let up = false;
  const shard = { status: Status.Ready as Status };
  const client = {
    on: (e: string, f: (arg?: unknown) => void) => on.set(e, f),
    once: (e: string, f: (arg?: unknown) => void) => on.set(e, f),
    isReady: () => up,
    ws: { shards: new Map([[0, shard]]) },
    application: {
      fetch: async () => {
        if (opts.fetchFails) throw new Error('nope');
        return { interactionsEndpointURL: opts.endpoint ?? null };
      },
    },
    login: async () => {
      if (opts.loginFails) throw new Error('TokenInvalid');
      up = true;
    },
  } as unknown as Client;
  return { client, shard, emit: (e: string, arg?: unknown) => on.get(e)?.(arg) };
}
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function connected(opts: Parameters<typeof fakeClient>[0] = {}) {
  const fake = fakeClient(opts);
  const g = startSynapseGateway('t', async () => {}, () => fake.client);
  fake.emit('clientReady');
  await tick();
  return { ...fake, g };
}

describe("Synapse's gateway", () => {
  test('is ready once connected, and hands every interaction to the handler', async () => {
    const { client, emit } = fakeClient();
    const seen: unknown[] = [];
    const g = startSynapseGateway('t', async (i: Interaction) => void seen.push(i), () => client);
    emit('clientReady');
    await tick();
    emit('interactionCreate', { id: 'press' });
    expect(g.ready()).toBe(true);
    expect(seen).toEqual([{ id: 'press' }]);
  });

  test('is not ready while the shard is reconnecting, though the client still says it is', async () => {
    const { g, shard, client } = await connected();
    shard.status = Status.Connecting;
    expect(client.isReady()).toBe(true);
    expect(g.ready()).toBe(false);
    shard.status = Status.Ready;
    expect(g.ready()).toBe(true);
  });

  test('is not ready when the app sends presses to an endpoint URL, or its settings cannot be read', async () => {
    expect((await connected({ endpoint: 'https://example.invalid/i' })).g.ready()).toBe(false);
    expect((await connected({ fetchFails: true })).g.ready()).toBe(false);
  });

  test('tries a failed login again with a fresh client, without throwing', async () => {
    const clients = [fakeClient({ loginFails: true }), fakeClient()];
    let made = 0;
    const g = startSynapseGateway('t', async () => {}, () => clients[made++]!.client, 5);
    expect(g.ready()).toBe(false);
    await tick(20);
    expect(made).toBe(2);
    clients[1]!.emit('clientReady');
    await tick();
    expect(g.ready()).toBe(true);
  });
});

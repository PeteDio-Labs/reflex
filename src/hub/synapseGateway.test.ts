import { describe, expect, test } from 'bun:test';
import type { Client, Interaction } from 'discord.js';
import { startSynapseGateway } from './synapseGateway.js';

function fakeClient(opts: { endpoint?: string; loginFails?: boolean } = {}) {
  const on = new Map<string, (arg?: unknown) => void>();
  let up = false;
  const client = {
    on: (e: string, f: (arg?: unknown) => void) => on.set(e, f),
    once: (e: string, f: (arg?: unknown) => void) => on.set(e, f),
    isReady: () => up,
    application: { fetch: async () => ({ interactionsEndpointURL: opts.endpoint ?? null }) },
    login: async () => {
      if (opts.loginFails) throw new Error('TokenInvalid');
      up = true;
    },
  } as unknown as Client;
  return { client, emit: (e: string, arg?: unknown) => on.get(e)?.(arg) };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("Synapse's gateway", () => {
  test('is ready once connected, and hands every interaction to the handler', async () => {
    const { client, emit } = fakeClient();
    const seen: unknown[] = [];
    const g = startSynapseGateway('t', async (i: Interaction) => void seen.push(i), client);
    emit('clientReady');
    await tick();
    emit('interactionCreate', { id: 'press' });
    expect(g.ready()).toBe(true);
    expect(seen).toEqual([{ id: 'press' }]);
  });

  test('is not ready when login fails, and the failure does not throw', async () => {
    const g = startSynapseGateway('t', async () => {}, fakeClient({ loginFails: true }).client);
    await tick();
    expect(g.ready()).toBe(false);
  });

  test('is not ready when the app sends presses to an endpoint URL instead', async () => {
    const { client, emit } = fakeClient({ endpoint: 'https://example.invalid/i' });
    const g = startSynapseGateway('t', async () => {}, client);
    emit('clientReady');
    await tick();
    expect(g.ready()).toBe(false);
  });
});

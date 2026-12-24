/**
 * Synapse's gateway connection (CHG-0014, PET-1004). Discord delivers a button press to the app
 * that sent the card, so Claude's cards need Synapse to listen. No intents and no privileged data:
 * interactions arrive without any. A failed login is logged and tried again, and never stops the
 * process. While `ready()` is false, the hub sends button cards through Reflex.
 *
 * ⚠ The token is never logged. A login error is reported by name and code only.
 */
import { Client, Partials, Status, type Interaction } from 'discord.js';
import { logger } from '../utils/index.js';

export interface SynapseGateway {
  ready(): boolean;
}

/** The wait before another try at a failed login or settings read. It doubles up to the second figure. */
const RETRY_MS = 60_000;
const RETRY_MAX_MS = 15 * 60_000;

export function startSynapseGateway(
  token: string,
  onInteraction: (interaction: Interaction) => Promise<void>,
  makeClient: () => Client = () => new Client({ intents: [], partials: [Partials.Channel] }),
  retryMs: number = RETRY_MS,
): SynapseGateway {
  let client: Client;
  // With an interactions endpoint URL set, Discord sends presses there and not to the gateway, so
  // nothing counts as ready until the app's settings are read and hold none.
  let noEndpoint = false;
  let wait = retryMs;
  const describe = (err: unknown) => (err instanceof Error ? `${err.name} ${(err as { code?: unknown }).code ?? ''}`.trim() : 'unknown');
  const later = (f: () => void) => {
    setTimeout(f, wait).unref();
    wait = Math.min(wait * 2, RETRY_MAX_MS);
  };

  const readSettings = () => {
    client.application
      ?.fetch()
      .then((app) => {
        noEndpoint = !app.interactionsEndpointURL;
        if (noEndpoint) logger.info('[synapse] gateway connected, button cards go through Synapse');
        else logger.warn('[synapse] an Interactions Endpoint URL is set on the app, so button cards stay on Reflex');
      })
      .catch((err) => {
        logger.warn(`[synapse] could not read the app settings, button cards stay on Reflex: ${describe(err)}`);
        later(readSettings);
      });
  };

  const connect = () => {
    client = makeClient();
    client.on('error', (err) => logger.warn(`[synapse] gateway error: ${describe(err)}`));
    client.on('interactionCreate', (interaction) => {
      onInteraction(interaction).catch((err) => logger.error(`[synapse] button handler failed: ${err instanceof Error ? err.message : String(err)}`));
    });
    client.once('clientReady', () => {
      wait = retryMs;
      readSettings();
    });
    client.login(token).catch((err) => {
      logger.warn(`[synapse] gateway login failed, button cards stay on Reflex: ${describe(err)}`);
      later(connect);
    });
  };
  connect();

  // `isReady()` stays true after the first connection, so each shard's own status is what says presses arrive.
  const listening = () => {
    const shards = [...(client.ws?.shards?.values() ?? [])];
    return client.isReady() && shards.length > 0 && shards.every((s) => s.status === Status.Ready);
  };
  return { ready: () => noEndpoint && listening() };
}

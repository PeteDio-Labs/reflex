/**
 * Synapse's gateway connection (CHG-0014, PET-1004). Discord delivers a button press to the app
 * that sent the card, so Claude's cards need Synapse to listen. No intents and no privileged data:
 * interactions arrive without any. A failed login is logged and never stops the process, and the
 * hub then sends button cards through Reflex, because `ready()` stays false.
 *
 * ⚠ The token is never logged. A login error is reported by name and code only.
 */
import { Client, Partials, type Interaction } from 'discord.js';
import { logger } from '../utils/index.js';

export interface SynapseGateway {
  ready(): boolean;
}

export function startSynapseGateway(
  token: string,
  onInteraction: (interaction: Interaction) => Promise<void>,
  client: Client = new Client({ intents: [], partials: [Partials.Channel] }),
): SynapseGateway {
  // With an interactions endpoint URL set, Discord sends presses there and not to the gateway.
  let endpointSet = false;
  const describe = (err: unknown) => (err instanceof Error ? `${err.name} ${(err as { code?: unknown }).code ?? ''}`.trim() : 'unknown');
  client.on('error', (err) => logger.warn(`[synapse] gateway error: ${describe(err)}`));
  client.on('interactionCreate', (interaction) => {
    onInteraction(interaction).catch((err) => logger.error(`[synapse] button handler failed: ${err instanceof Error ? err.message : String(err)}`));
  });
  client.once('clientReady', () => {
    client.application
      ?.fetch()
      .then((app) => {
        endpointSet = Boolean(app.interactionsEndpointURL);
        if (endpointSet) logger.warn('[synapse] an Interactions Endpoint URL is set on the app, so button cards stay on Reflex');
        else logger.info('[synapse] gateway connected, button cards go through Synapse');
      })
      .catch((err) => logger.warn(`[synapse] could not read the app settings: ${describe(err)}`));
  });
  client.login(token).catch((err) => logger.warn(`[synapse] gateway login failed, button cards stay on Reflex: ${describe(err)}`));
  return { ready: () => client.isReady() && !endpointSet };
}

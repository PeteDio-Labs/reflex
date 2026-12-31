// /render — put the lab in render mode, or take it out (PET-1383).
//
// On: Thalamus gives every GPU to the render, sends alert triage to Haiku, and turns every other
// Qwen call away until the render ends. It ends itself when no card has rendered for 15 minutes.
import { SlashCommandBuilder, ApplicationIntegrationType, InteractionContextType } from 'discord.js';

export const renderCommand = new SlashCommandBuilder()
  .setName('render')
  .setDescription('Give every GPU to the render, and hold Qwen jobs until it ends')
  .addStringOption((option) =>
    option.setName('mode').setDescription('on, off or status').setRequired(true).addChoices({ name: 'on', value: 'on' }, { name: 'off', value: 'off' }, { name: 'status', value: 'status' }),
  )
  .setIntegrationTypes([ApplicationIntegrationType.UserInstall])
  .setContexts([
    InteractionContextType.Guild,
    InteractionContextType.BotDM,
    InteractionContextType.PrivateChannel,
  ])
  .toJSON();

export default renderCommand;

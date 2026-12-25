// Entry point
import { start } from './main.js';
import { logger } from './utils/index.js';
import { installLaneAuth } from './utils/laneAuth.js';

// Before anything calls Ollama (PET-1342). A malformed value stops the start.
const lanes = installLaneAuth();
if (lanes.length) logger.info(`lane auth: a bearer for ${lanes.join(', ')}`);

start().catch((error) => {
  logger.error('Failed to start bot:', error);
  process.exit(1);
});

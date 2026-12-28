// Command definitions. /render puts the lab in render mode (PET-1383), and /status, which reports what Reflex is holding, /update,
// which starts a media update through GitHub Actions (PET-395), and /lab, which asks the
// lab-map agent (PET-669). /report sends a scheduled report now (PET-701).
//
// /ask went in PET-518: Muse asks tracerr with its own token now. /help went with the
// tool layer it documented — it listed mission_control, web_search and calculate, none of
// which exist here now.
import { statusCommand } from './status.js';
import { updateCommand } from './update.js';
import { labCommand } from './lab.js';
import { reportCommand } from './report.js';
import { renderCommand } from './render.js';

export { statusCommand, updateCommand, labCommand, reportCommand, renderCommand };
export const allCommands = [statusCommand, updateCommand, labCommand, reportCommand, renderCommand];

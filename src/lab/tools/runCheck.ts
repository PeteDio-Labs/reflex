/**
 * run_check: prove a lab service does its job, by doing what a person would do with it (lab/prove/).
 *
 * `write` tier because a run is not free: it asks models and it writes one journal line. It changes no service,
 * files nothing and sends no Discord message.
 */
import { z } from 'zod';
import { SERVICES } from '../prove/types.js';
import type { Answer, ProveRunner } from '../prove/runner.js';
import type { LabTool } from './types.js';

export function runCheckTool(runner: ProveRunner): LabTool {
  const input = z.strictObject({
    service: z.enum(SERVICES),
    last: z.boolean().optional().describe('Read the last outcome, or whether a run is in progress, without starting one'),
  });
  return {
    name: 'run_check',
    readOnly: false,
    description:
      "Prove a lab service works before you call work on it done. Each check does what a person would do: recall searches known questions, reflex runs a silent alert drill and traces it, planner runs one fixed goal end to end, media reads the stack verdict and both Plex libraries, backups needs pve02 and pve03 to have reported last night’s archives, vault needs it unsealed and readable, site loads every pdlab.dev page, memory reads the journal back, models asks one question through the gateway, tracker reads a work item, telemetry needs every metrics target and fresh hub logs, signin needs Authentik’s login flow and keys. A pass returns a `proof` line to put in the ticket's close. " +
      'A fail names the step and what it saw. `not_run` means nothing was proven. `running` means call again with last: true. It sends no Discord message.',
    input,
    async run({ service, last }: z.infer<typeof input>) {
      const a: Answer = last ? runner.last(service) : await runner.run(service);
      return { source: 'steps' in a ? `${service} check: ${a.steps.length} steps, run at ${a.ranAt}` : `${service} check: ${a.verdict}`, data: a };
    },
  };
}

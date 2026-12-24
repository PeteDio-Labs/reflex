/** Memory: Hippocampus reads back the journal, and somebody wrote in it lately. Only counts and a time leave this file. */
import { readEntries, type HippocampusConfig } from '../tools/hippocampus.js';
import { step, type Check, type Step } from './types.js';

export const MAX_QUIET_HOURS = 24;

export function memoryCheck(cfg: HippocampusConfig | null, now: () => Date = () => new Date()): Check {
  return async () => {
    if (!cfg) return { notRun: 'LAB_HIPPOCAMPUS_TOKEN is not set' };
    const steps: Step[] = [];
    await step(steps, `the journal reads back, with a session's entry from the last ${MAX_QUIET_HOURS} hours`, async () => {
      const { entries } = await readEntries(cfg, 50);
      // Every check journals its own receipt, a failed one too. Those must not make a quiet journal look used.
      const others = entries.filter((e) => !e.tags?.includes('prove'));
      const newest = Math.max(0, ...others.map((e) => Date.parse(e.at)).filter(Number.isFinite));
      const fresh = now().getTime() - newest <= MAX_QUIET_HOURS * 3_600_000;
      return { ok: newest > 0 && fresh, saw: `${entries.length} entries read, ${others.length} not from a check, newest ${newest ? new Date(newest).toISOString() : 'none'}` };
    });
    return steps;
  };
}

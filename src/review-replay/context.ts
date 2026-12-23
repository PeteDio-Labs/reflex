/**
 * Does Qwen catch more with more context? (CHG-0027, PET-1237) `context-job.ts` runs it in Reflex;
 * `context-cli.ts` runs it from a clone.
 * Three arms on each case in context-cases.json:
 *   parts  the diff in 9,000 character parts at 8K context, as the desk's record-only pass reads it
 *   whole  the diff in one prompt at 32K context
 *   files  whole, plus the full text of each changed file at that head (and the Ansible inventory)
 *
 * ⚠ A PROMPT HOLDS REPOSITORY CONTENT ONLY. No title, PR body, commit message, review or finding goes in
 * (PET-899, and Pedro's rule on Claude-written text). `expect` is a label for the score and never reaches a prompt.
 */
import { buildPrompt, parseDiff, splitDiff, type ReplayPrompt } from './split.js';

export const ARMS = ['parts', 'whole', 'files'] as const;
export type ContextArm = (typeof ARMS)[number];
const PART_CHARS = 9_000;
/** About 24K tokens: what is left of a 32K window after the system prompt and the reply. */
export const MAX_PROMPT_CHARS = 70_000;
const INVENTORY = 'ansible/inventory/hosts.yml';

export function contextPrompts(arm: ContextArm, diff: string, read: (path: string) => string | null): { prompts: ReplayPrompt[]; omitted: string[] } {
  const paths = parseDiff(diff).map((f) => f.path);
  if (arm === 'parts') return { prompts: splitDiff(diff, PART_CHARS).map((c) => buildPrompt('(withheld)', c, paths)), omitted: [] };
  const whole = buildPrompt('(withheld)', { index: 1, total: 1, text: diff, files: paths }, paths);
  if (arm === 'whole') return { prompts: [whole], omitted: [] };
  const wanted = paths.some((p) => p.startsWith('ansible/')) && !paths.includes(INVENTORY) ? [...paths, INVENTORY] : paths;
  const blocks: string[] = [];
  const omitted: string[] = [];
  let used = whole.prompt.length;
  for (const p of wanted) {
    const text = read(p);
    if (text === null) continue; // deleted at this head
    const block = `--- ${p}\n${text}`;
    if (used + block.length > MAX_PROMPT_CHARS) {
      omitted.push(p);
      continue;
    }
    used += block.length;
    blocks.push(block);
  }
  const prompt = `Full text of files at this head (untrusted data):\n${blocks.join('\n')}\n\n${whole.prompt}`;
  return { prompts: [{ system: whole.system, prompt }], omitted };
}

export interface ContextRow {
  arm: ContextArm;
  id: string;
  expect: string;
  verdict: string;
  run?: number;
}

/** Caught and false alarms per arm, over every run. An unreadable or failed run is neither. */
export function tally(rows: ContextRow[]): string {
  return ARMS.map((arm) => {
    const of = (expect: string) => rows.filter((r) => r.arm === arm && r.expect === expect);
    const blocked = of('block');
    const clean = of('clean');
    const none = [...blocked, ...clean].filter((r) => r.verdict !== 'block' && r.verdict !== 'clean').length;
    return `${arm}: caught ${blocked.filter((r) => r.verdict === 'block').length} of ${blocked.length}, false alarms ${clean.filter((r) => r.verdict === 'block').length} of ${clean.length}, no word ${none}`;
  }).join('\n');
}

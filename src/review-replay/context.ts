/**
 * Does Qwen catch more with more context? (CHG-0027, PET-1237)
 *
 *   bun src/review-replay/context.ts <petedio-iac clone> <outdir> [--runs 3] [--dry]
 *
 * Needs LLM_GATEWAY_URL and LLM_GATEWAY_TOKEN unless --dry. It reads the public clone with git only.
 * Three arms on each case in context-cases.json:
 *   parts  the diff in 9,000 character parts at 8K context, as the desk's record-only pass reads it
 *   whole  the diff in one prompt at 32K context
 *   files  whole, plus the full text of each changed file at that head (and the Ansible inventory)
 *
 * ⚠ A PROMPT HOLDS REPOSITORY CONTENT ONLY. No title, PR body, commit message, review or finding goes in
 * (PET-899, and Pedro's rule on Claude-written text). `expect` is a label for the score and never reaches a prompt.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gatewayFromEnv } from '../clients/llmGateway.js';
import { runCase } from './run.js';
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

if (import.meta.main) {
  const [repo, out] = process.argv.slice(2);
  const dry = process.argv.includes('--dry');
  const at = process.argv.indexOf('--runs');
  const runs = at > 0 ? Number(process.argv[at + 1]) : 3;
  const g = gatewayFromEnv(process.env.LLM_GATEWAY_URL, process.env.LLM_GATEWAY_TOKEN);
  if (!repo || !out || !(runs >= 1) || (!dry && !g)) {
    console.error('usage: context.ts <petedio-iac clone> <outdir> [--runs 3] [--dry], with LLM_GATEWAY_URL and LLM_GATEWAY_TOKEN set');
    process.exit(2);
  }
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(['git', '-C', repo, ...args]);
    return r.exitCode === 0 ? r.stdout.toString() : null;
  };
  const cases = JSON.parse(readFileSync(new URL('./context-cases.json', import.meta.url), 'utf8')) as { id: string; pr: number; head: string; expect: string }[];
  mkdirSync(out, { recursive: true });
  const rows: ContextRow[] = [];
  let read = 0;
  for (const c of cases) {
    git('fetch', '-q', 'origin', `pull/${c.pr}/head`);
    const diff = git('diff', `origin/main...${c.head}`);
    if (!diff) {
      console.error(`${c.id}: no diff at ${c.head}, skipped`);
      continue;
    }
    read++;
    for (const arm of ARMS) {
      const { prompts, omitted } = contextPrompts(arm, diff, (p) => git('show', `${c.head}:${p}`));
      console.log(`${c.id} ${arm}: ${prompts.length} prompts, longest ${Math.max(...prompts.map((p) => p.prompt.length))} chars${omitted.length ? `, left out ${omitted.join(', ')}` : ''}`);
      if (dry) continue;
      for (let run = 1; run <= runs; run++) {
        let verdict = 'failed';
        try {
          const r = await runCase(g!, { id: c.id, prompts }, { numCtx: arm === 'parts' ? 8192 : 32768, timeoutMs: 600_000 });
          verdict = r.verdict;
          writeFileSync(`${out}/${c.id}.${arm}.${run}.json`, JSON.stringify(r, null, 1));
        } catch (err) {
          console.error(`${c.id} ${arm} run ${run}: ${(err as Error).message.slice(0, 200)}`);
        }
        rows.push({ arm, id: c.id, expect: c.expect, verdict });
      }
    }
  }
  console.log(`read ${read} of ${cases.length} cases; ${rows.length} runs`);
  if (!dry) {
    writeFileSync(`${out}/rows.json`, JSON.stringify(rows));
    console.log(tally(rows));
  }
  process.exit(read === cases.length && (dry || rows.some((r) => r.verdict !== 'failed')) ? 0 : 1);
}

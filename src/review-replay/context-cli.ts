/**
 * The context test from a clone:
 *
 *   bun src/review-replay/context-cli.ts <petedio-iac clone> <outdir> [--runs 3] [--dry]
 *
 * Needs LLM_GATEWAY_URL and LLM_GATEWAY_TOKEN unless --dry. It reads the public clone with git only.
 * Its own file, so that no command-line block is ever bundled into the Reflex binary.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gatewayFromEnv } from '../clients/llmGateway.js';
import { ARMS, contextPrompts, tally, type ContextRow } from './context.js';
import { runCase } from './run.js';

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

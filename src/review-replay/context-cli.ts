/**
 * Prints what the context test would send, from a clone, and calls no model:
 *
 *   bun src/review-replay/context-cli.ts <petedio-iac clone> <outdir> --dry
 *
 * The run itself is `context-job.ts`, inside Reflex. Its own file, so no command-line block is bundled into that binary.
 */
import { readFileSync } from 'node:fs';
import { ARMS, contextPrompts } from './context.js';
import toolOutput from './context-tools.json' with { type: 'json' };

const repo = process.argv[2];
if (!repo || !process.argv.includes('--dry')) {
  console.error('usage: context-cli.ts <petedio-iac clone> <outdir> --dry');
  process.exit(2);
}
const git = (...args: string[]) => {
  const r = Bun.spawnSync(['git', '-C', repo, ...args]);
  return r.exitCode === 0 ? r.stdout.toString() : null;
};
const cases = JSON.parse(readFileSync(new URL('./context-cases.json', import.meta.url), 'utf8')) as { id: string; pr: number; head: string }[];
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
    const { prompts, omitted } = contextPrompts(arm, diff, (p) => git('show', `${c.head}:${p}`), (toolOutput as Record<string, string>)[c.id]);
    console.log(`${c.id} ${arm}: ${prompts.length} prompts, longest ${Math.max(...prompts.map((p) => p.prompt.length))} chars${omitted.length ? `, left out ${omitted.join(', ')}` : ''}`);
  }
}
console.log(`read ${read} of ${cases.length} cases`);
process.exit(read === cases.length ? 0 : 1);

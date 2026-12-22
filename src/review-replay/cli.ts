/**
 * Writes the replay prompts for a list of cases, or runs them (`run outdir`). Usage: bun src/review-replay/cli.ts cases.json outdir [maxChars] [desk|skill|ci]
 * cases.json: [{ "id": "iac957-9a8aa4a", "title": "...", "diff": "path/to/file.diff" }]
 * Output: outdir/<id>.json holding { id, title, prompts: [{ system, prompt }] }. Diff and title only.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gatewayFromEnv } from '../clients/llmGateway.js';
import { runCase } from './run.js';
import { readLedger, summary } from './ledger.js';
import { buildPrompt, parseDiff, splitDiff, type Arm, type ReplayPrompt } from './split.js';

if (process.argv[2] === 'ledger') {
  // bun src/review-replay/cli.ts ledger entries.json cases.json   (entries.json: journal entries, tag review)
  const [, , , inPath, outPath] = process.argv;
  if (!inPath || !outPath) {
    console.error('usage: cli.ts ledger entries.json cases.json');
    process.exit(2);
  }
  const raw = JSON.parse(readFileSync(inPath, 'utf8')) as { entries?: unknown[] } | unknown[];
  const entries = (Array.isArray(raw) ? raw : raw.entries ?? []) as { text: string }[];
  const r = readLedger(entries);
  writeFileSync(outPath, JSON.stringify(r.cases, null, 1));
  console.log(summary(r));
  process.exit(r.cases.length === 0 ? 1 : 0); // an empty read is a failure, not a clean result
}

if (process.argv[2] === 'run') {
  // bun src/review-replay/cli.ts run outdir   (needs LLM_GATEWAY_URL and LLM_GATEWAY_TOKEN)
  const dir = process.argv[3];
  const g = gatewayFromEnv(process.env.LLM_GATEWAY_URL, process.env.LLM_GATEWAY_TOKEN);
  if (!dir || !g) {
    console.error('usage: cli.ts run outdir, with LLM_GATEWAY_URL and LLM_GATEWAY_TOKEN set');
    process.exit(2);
  }
  const names = readdirSync(dir).filter((n) => n.endsWith('.json') && !n.endsWith('.result.json'));
  let failed = 0;
  const tally: Record<string, number> = {};
  for (const n of names) {
    try {
      const c = JSON.parse(readFileSync(`${dir}/${n}`, 'utf8')) as { id: string; prompts: ReplayPrompt[] };
      const r = await runCase(g, c);
      writeFileSync(`${dir}/${c.id}.result.json`, JSON.stringify(r, null, 1));
      tally[r.verdict] = (tally[r.verdict] ?? 0) + 1;
      console.log(`${c.id}: ${r.verdict} (parts ${r.parts.join(',')})`);
    } catch (err) {
      failed++;
      console.error(`${n}: failed: ${(err as Error).message.slice(0, 200)}`);
    }
  }
  console.log(`ran ${names.length - failed} of ${names.length} cases; verdicts ${JSON.stringify(tally)}`);
  process.exit(names.length === 0 || failed || tally.unreadable ? 1 : 0);
}

const [casesPath, outDir, max = '9000', armArg = 'desk'] = process.argv.slice(2);
if (armArg !== 'desk' && armArg !== 'skill' && armArg !== 'ci') {
  console.error('arm must be desk, skill or ci');
  process.exit(2);
}
const arm: Arm = armArg;
if (!casesPath || !outDir) {
  console.error('usage: cli.ts cases.json outdir [maxChars] [desk|skill|ci]');
  process.exit(2);
}
const cases = JSON.parse(readFileSync(casesPath, 'utf8')) as { id: string; title: string; diff: string; evidence?: string }[];
mkdirSync(outDir, { recursive: true });
let calls = 0;
for (const c of cases) {
  if (arm === 'ci' && !c.evidence) {
    console.error(`${c.id}: the ci arm needs check results and this case has none`);
    process.exit(1);
  }
  const diff = readFileSync(c.diff, 'utf8');
  const files = parseDiff(diff).map((f) => f.path);
  const chunks = splitDiff(diff, Number(max));
  const prompts = chunks.map((k) => buildPrompt(c.title, k, files, arm, c.evidence ? readFileSync(c.evidence, 'utf8') : ''));
  writeFileSync(`${outDir}/${c.id}.json`, JSON.stringify({ id: c.id, title: c.title, prompts }));
  calls += prompts.length;
  console.log(`${c.id}: ${files.length} files, ${diff.length} chars, ${prompts.length} prompts, longest ${Math.max(...prompts.map((p) => p.prompt.length))}`);
}
console.log(`read ${cases.length} cases; wrote ${calls} prompts to ${outDir}`);
if (cases.length === 0) process.exit(1);

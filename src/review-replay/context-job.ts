/**
 * Runs the context test (`context.ts`) inside Reflex on 237, which already holds gateway access, so no token moves
 * (CHG-0027, PET-1237). It reads the public petedio-iac repository over HTTPS with no credential and no App quota.
 *
 * ⚠ ONE TIME, AND IT SURVIVES A RESTART. Each finished run is saved to a file beside the desk state, and a start
 * with every run saved calls no model. A deploy restarts Reflex, so an unsaved run is asked again.
 * ⚠ THE LOG HOLDS WORDS AND COUNTS ONLY. A reply stays in no log and no file.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { GatewaySettings } from '../clients/llmGateway.js';
import cases from './context-cases.json' with { type: 'json' };
import { ARMS, contextPrompts, tally, type ContextRow } from './context.js';
import { runCase } from './run.js';
import { parseDiff } from './split.js';

const REPO = 'PeteDio-Labs/petedio-iac';
/** The gateway or the network is down: stop, and the next start goes on from the saved runs. */
const MAX_FAILURES = 5;

export interface ContextJobDeps {
  gateway: GatewaySettings;
  path: string;
  runs?: number;
  log: { info(m: string): void; warn(m: string): void };
  cases?: { id: string; head: string; expect: string }[];
  fetchImpl?: typeof fetch;
  run?: typeof runCase;
}

async function text(url: string, fetchImpl: typeof fetch): Promise<string | null> {
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(60_000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GitHub answered ${r.status}`);
  return r.text();
}

function saved(path: string): ContextRow[] {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as ContextRow[];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err; // an unreadable file must not start the whole test again
  }
}

export async function runContextJob(d: ContextJobDeps): Promise<{ done: number; wanted: number }> {
  const list = d.cases ?? cases;
  const runs = d.runs ?? 3;
  const fetchImpl = d.fetchImpl ?? fetch;
  const ask = d.run ?? runCase;
  const wanted = list.length * ARMS.length * runs;
  const rows = saved(d.path);
  if (rows.length >= wanted) {
    d.log.info(`context test: all ${wanted} runs are saved`);
    return { done: rows.length, wanted };
  }
  d.log.info(`context test: ${rows.length} of ${wanted} runs saved, running the rest`);
  const have = new Set(rows.map((r) => `${r.id} ${r.arm} ${r.run}`));
  let failures = 0;
  for (const c of list) {
    const todo = ARMS.flatMap((arm) => Array.from({ length: runs }, (_, i) => ({ arm, run: i + 1 }))).filter((t) => !have.has(`${c.id} ${t.arm} ${t.run}`));
    if (!todo.length) continue;
    let diff: string;
    const files = new Map<string, string | null>();
    try {
      const found = await text(`https://github.com/${REPO}/compare/main...${c.head}.diff`, fetchImpl);
      if (!found) throw new Error('no diff');
      diff = found;
      const paths = parseDiff(diff).map((f) => f.path);
      for (const p of [...paths, 'ansible/inventory/hosts.yml']) files.set(p, await text(`https://raw.githubusercontent.com/${REPO}/${c.head}/${p}`, fetchImpl));
    } catch (err) {
      d.log.warn(`context test: ${c.id} could not be read, skipped this start: ${(err as Error).message.slice(0, 160)}`);
      if (++failures >= MAX_FAILURES) break;
      continue;
    }
    for (const t of todo) {
      const { prompts, omitted } = contextPrompts(t.arm, diff, (p) => files.get(p) ?? null);
      try {
        const r = await ask(d.gateway, { id: c.id, prompts }, { numCtx: t.arm === 'parts' ? 8192 : 32768, timeoutMs: 600_000 });
        rows.push({ arm: t.arm, id: c.id, expect: c.expect, run: t.run, verdict: r.verdict });
        writeFileSync(`${d.path}.tmp`, JSON.stringify(rows));
        renameSync(`${d.path}.tmp`, d.path);
        failures = 0;
        d.log.info(`context test: ${c.id} ${t.arm} run ${t.run} expect ${c.expect} got ${r.verdict}${omitted.length ? `, ${omitted.length} files left out` : ''} (${rows.length} of ${wanted})`);
      } catch (err) {
        d.log.warn(`context test: ${c.id} ${t.arm} run ${t.run} failed: ${(err as Error).message.slice(0, 160)}`);
        if (++failures >= MAX_FAILURES) break;
      }
    }
    if (failures >= MAX_FAILURES) {
      d.log.warn(`context test: stopped after ${MAX_FAILURES} failures in a row at ${rows.length} of ${wanted} runs; the next start goes on`);
      break;
    }
  }
  if (rows.length >= wanted) for (const line of tally(rows).split('\n')) d.log.info(`context test result: ${line}`);
  return { done: rows.length, wanted };
}

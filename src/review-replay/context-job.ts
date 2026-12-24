/**
 * Runs the context test (`context.ts`) inside Reflex on 237, which already holds gateway access, so no token moves
 * (CHG-0027, PET-1237). It reads the public petedio-iac repository over HTTPS with no credential and no App quota.
 *
 * ⚠ FOUR ARMS RUN ON ONE MODEL AT ONE CONTEXT SIZE, so they differ only in what the prompt holds: the 3060 Ti lane,
 * which leaves the laptop lane to alert triage. `parts14` sends the `parts` prompts to the laptop lane at 8K, where
 * the gateway serves qwen3-gpu:14b, the model triage already loads there. Every arm sends one call at a time, at the
 * back of the queue, with a pause.
 * ⚠ ONE TIME, AND IT SURVIVES A RESTART. Each finished run is saved beside the desk state. A run that fails twice is
 * saved as `failed`, so no restart asks it again. A start with every run saved calls no model. `parts14` is the
 * exception: its lane comes and goes, so a failure there is never saved, and it stops until the next start.
 * ⚠ THE LOG HOLDS WORDS AND COUNTS ONLY. A reply stays in no log and no file.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { gatewayAsk, type GatewaySettings } from '../clients/llmGateway.js';
import cases from './context-cases.json' with { type: 'json' };
import toolOutput from './context-tools.json' with { type: 'json' };
import { ARMS, contextPrompts, tally, type ContextArm, type ContextRow } from './context.js';
import { combineVerdicts, parseDiff, type ReplayPrompt } from './split.js';

const REPO = 'PeteDio-Labs/petedio-iac';
/** The gateway or the lane is down: stop, and the next start goes on. */
const MAX_FAILURES = 5;
const MAX_ATTEMPTS = 2;
export const NUM_CTX = 16_384;
/** The most the gateway treats as a short prompt. Above it, the laptop lane answers with the 8B model. */
export const NUM_CTX_14B = 8_192;

export interface ContextJobDeps {
  gateway: GatewaySettings;
  path: string;
  runs?: number;
  pauseMs?: number;
  log: { info(m: string): void; warn(m: string): void };
  cases?: { id: string; head: string; expect: string }[];
  fetchImpl?: typeof fetch;
  tools?: Record<string, string>;
  ask?: (gateway: GatewaySettings, prompt: ReplayPrompt, arm: ContextArm) => Promise<string>;
}

interface State {
  rows: ContextRow[];
  attempts: Record<string, number>;
}

export const laneFor = (arm: ContextArm) => (arm === 'parts14' ? { lane: 'laptop', numCtx: NUM_CTX_14B } : { lane: '3060ti', numCtx: NUM_CTX });
const askLane = (gateway: GatewaySettings, p: ReplayPrompt, arm: ContextArm) =>
  gatewayAsk(gateway, { caller: 'review-replay', provider: 'ollama', ...laneFor(arm), maxTokens: 512, priority: 9, system: p.system, prompt: p.prompt }, 240_000);

async function text(url: string, fetchImpl: typeof fetch): Promise<string | null> {
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(60_000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GitHub answered ${r.status}`);
  return r.text();
}

function load(path: string): State {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as State;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { rows: [], attempts: {} };
    throw err; // an unreadable file must not start the whole test again
  }
}

export async function runContextJob(d: ContextJobDeps): Promise<{ done: number; wanted: number }> {
  const list = d.cases ?? cases;
  const runs = d.runs ?? 3;
  const fetchImpl = d.fetchImpl ?? fetch;
  const ask = d.ask ?? askLane;
  const tools: Record<string, string> = d.tools ?? toolOutput;
  const wanted = list.length * ARMS.length * runs;
  const state = load(d.path);
  if (state.rows.length >= wanted) {
    d.log.info(`context test: all ${wanted} runs are saved`);
    return { done: state.rows.length, wanted };
  }
  d.log.info(`context test: ${state.rows.length} of ${wanted} runs saved, running the rest`);
  const save = () => {
    writeFileSync(`${d.path}.tmp`, JSON.stringify(state));
    renameSync(`${d.path}.tmp`, d.path);
  };
  const have = new Set(state.rows.map((r) => `${r.id} ${r.arm} ${r.run}`));
  let failures = 0;
  // The laptop lane leaves the pool while its card codes or draws, and the laptop sleeps. That is no verdict on a case.
  let laptopAway = false;
  outer: for (const c of list) {
    const todo = ARMS.flatMap((arm) => Array.from({ length: runs }, (_, i) => ({ arm, run: i + 1 }))).filter((t) => !have.has(`${c.id} ${t.arm} ${t.run}`));
    if (!todo.length) continue;
    let diff: string;
    const files = new Map<string, string | null>();
    try {
      const found = await text(`https://github.com/${REPO}/compare/main...${c.head}.diff`, fetchImpl);
      if (!found) throw new Error('no diff');
      diff = found;
      for (const p of [...parseDiff(diff).map((f) => f.path), 'ansible/inventory/hosts.yml']) files.set(p, await text(`https://raw.githubusercontent.com/${REPO}/${c.head}/${p}`, fetchImpl));
    } catch (err) {
      d.log.warn(`context test: ${c.id} could not be read, skipped this start: ${(err as Error).message.slice(0, 160)}`);
      if (++failures >= MAX_FAILURES) break;
      continue;
    }
    for (const t of todo) {
      if (t.arm === 'parts14' && laptopAway) continue;
      const key = `${c.id} ${t.arm} ${t.run}`;
      const { prompts, omitted } = contextPrompts(t.arm, diff, (p) => files.get(p) ?? null, tools[c.id]);
      // Counted before the call, so a restart in the middle of one counts too.
      state.attempts[key] = (state.attempts[key] ?? 0) + 1;
      save();
      let verdict: string | null = null;
      try {
        const replies: string[] = [];
        for (const p of prompts) {
          replies.push(await ask(d.gateway, p, t.arm));
          await Bun.sleep(d.pauseMs ?? 10_000);
        }
        verdict = combineVerdicts(replies).verdict;
        failures = 0;
      } catch (err) {
        d.log.warn(`context test: ${key} failed: ${(err as Error).message.slice(0, 160)}`);
        if (t.arm === 'parts14') {
          // Not counted and never saved as failed: the next start asks again.
          laptopAway = true;
          state.attempts[key]!--;
          save();
          d.log.warn('context test: parts14 waits for the next start');
        } else {
          failures++;
          if (state.attempts[key]! >= MAX_ATTEMPTS) verdict = 'failed';
        }
        await Bun.sleep(d.pauseMs ?? 30_000);
      }
      if (verdict) {
        state.rows.push({ arm: t.arm, id: c.id, expect: c.expect, run: t.run, verdict });
        save();
        d.log.info(`context test: ${key} expect ${c.expect} got ${verdict}${omitted.length ? `, ${omitted.length} files left out` : ''} (${state.rows.length} of ${wanted})`);
      }
      if (failures >= MAX_FAILURES) {
        d.log.warn(`context test: stopped after ${MAX_FAILURES} failures in a row at ${state.rows.length} of ${wanted} runs; the next start goes on`);
        break outer;
      }
    }
  }
  if (state.rows.length >= wanted) for (const line of tally(state.rows).split('\n')) d.log.info(`context test result: ${line}`);
  return { done: state.rows.length, wanted };
}

/**
 * Runs the reviewer exam (`exam.ts`) once inside Reflex, which already holds gateway access, so no token moves.
 * It reads public repositories over HTTPS with no credential and no App quota.
 *
 * ⚠ EACH RESULT IS SAVED, so a restart asks nothing twice. A run that fails twice is left out and counted as
 * missing in the log. A call the gateway refused or never received costs nothing: it uses no attempt, and that
 * reviewer waits for the next start. So a spent hosted cap or a sleeping lane drops no case.
 * ⚠ THE LOG HOLDS WORDS AND COUNTS ONLY. A reply stays in no log and no file.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { gatewayAsk, type GatewaySettings } from '../clients/llmGateway.js';
import cases from './exam-cases.json' with { type: 'json' };
import { examPrompts, examTally, judge, REVIEWERS, type ExamCase, type ExamRow, type Reviewer } from './exam.js';
import type { ReplayPrompt } from './split.js';

const MAX_FAILURES = 5;
const MAX_ATTEMPTS = 2;
/** Refused (the cap, a full queue, no lane) or never sent. A timeout is not here: a hosted call may still bill. */
const NOTHING_SPENT = /\b(429|502|503)\b|budget|ask failed/i;

export interface ExamJobDeps {
  gateway: GatewaySettings;
  path: string;
  log: { info(m: string): void; warn(m: string): void };
  cases?: ExamCase[];
  pauseMs?: number;
  fetchImpl?: typeof fetch;
  ask?: (gateway: GatewaySettings, reviewer: Reviewer, prompt: ReplayPrompt) => Promise<string>;
}

interface State {
  rows: ExamRow[];
  attempts: Record<string, number>;
}

const askReviewer = (gateway: GatewaySettings, reviewer: Reviewer, p: ReplayPrompt) =>
  gatewayAsk(
    gateway,
    {
      caller: 'review-replay',
      // Haiku thinks before it answers and both count against the limit: at 800 it returned no text (HTTP 502).
      ...(reviewer === 'qwen' ? { provider: 'ollama' as const, lane: '3060ti', numCtx: 16_384, maxTokens: 512 } : { provider: 'haiku' as const, maxTokens: 2048 }),
      priority: 9,
      system: p.system,
      prompt: p.prompt,
    },
    240_000,
  );

function load(path: string): State {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as State;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { rows: [], attempts: {} };
    throw err; // an unreadable file must not start the whole exam again
  }
}

export async function runExamJob(d: ExamJobDeps): Promise<{ done: number; wanted: number }> {
  const list = d.cases ?? (cases as ExamCase[]);
  const wanted = list.length * REVIEWERS.length;
  const state = load(d.path);
  const report = () => {
    for (const line of examTally(state.rows).split('\n')) d.log.info(`review exam result: ${line} (${state.rows.length} of ${wanted} runs)`);
  };
  if (state.rows.length >= wanted) {
    report();
    return { done: state.rows.length, wanted };
  }
  d.log.info(`review exam: ${state.rows.length} of ${wanted} runs saved, running the rest`);
  const save = () => {
    writeFileSync(`${d.path}.tmp`, JSON.stringify(state));
    renameSync(`${d.path}.tmp`, d.path);
  };
  const have = new Set(state.rows.map((r) => `${r.id} ${r.reviewer}`));
  let failures = 0;
  const down = new Set<Reviewer>();
  for (const c of list) {
    const todo = REVIEWERS.filter((r) => !down.has(r) && !have.has(`${c.id} ${r}`) && (state.attempts[`${c.id} ${r}`] ?? 0) < MAX_ATTEMPTS);
    if (!todo.length) continue;
    let diff: string;
    try {
      const res = await (d.fetchImpl ?? fetch)(`https://github.com/${c.repo}/commit/${c.sha}.diff`, { signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
      diff = await res.text();
      if (!diff.includes('diff --git ')) throw new Error('no diff');
    } catch (err) {
      d.log.warn(`review exam: ${c.id} could not be read: ${(err as Error).message.slice(0, 160)}`);
      if (++failures >= MAX_FAILURES) break;
      continue;
    }
    for (const reviewer of todo) {
      const key = `${c.id} ${reviewer}`;
      state.attempts[key] = (state.attempts[key] ?? 0) + 1; // counted first, so a restart mid-call counts too
      save();
      try {
        const replies: string[] = [];
        for (const p of examPrompts(reviewer, diff)) {
          replies.push(await (d.ask ?? askReviewer)(d.gateway, reviewer, p));
          await Bun.sleep(d.pauseMs ?? 5_000);
        }
        const result = judge(c, replies);
        state.rows.push({ reviewer, id: c.id, expect: c.expect, ...result });
        save();
        failures = 0;
        d.log.info(`review exam: ${key} expect ${c.expect} got ${result.verdict}${result.named ? ', named the bug' : ''} (${state.rows.length} of ${wanted})`);
      } catch (err) {
        const why = (err as Error).message.slice(0, 160);
        d.log.warn(`review exam: ${key} failed: ${why}`);
        if (NOTHING_SPENT.test(why)) {
          state.attempts[key]!--;
          save();
          down.add(reviewer);
          d.log.warn(`review exam: ${reviewer} waits for the next start`);
          continue;
        }
        failures++;
        await Bun.sleep(d.pauseMs ?? 30_000);
      }
    }
    if (failures >= MAX_FAILURES) {
      d.log.warn(`review exam: stopped after ${MAX_FAILURES} failures in a row at ${state.rows.length} of ${wanted} runs; the next start goes on`);
      break;
    }
  }
  report();
  return { done: state.rows.length, wanted };
}

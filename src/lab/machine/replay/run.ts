/**
 * bun run replay: score the plan state, the alert, brief and scene skills against their replay sets on the live model.
 *   LAB_OLLAMA_URL (default http://192.168.50.246:11434), LAB_MODEL (default qwen3:8b), and LLM_GATEWAY_URL plus
 *   LLM_GATEWAY_TOKEN to go through the gateway. Exits 1 below any threshold, and prints how many cases it read.
 */
import { gatewayFromEnv } from '../../../clients/llmGateway.js';
import { ollamaCaller } from '../../ollama.js';
import { installLaneAuth } from '../../../utils/laneAuth.js';
import { CASES, THRESHOLDS } from './cases.js';
import { evaluate, runReplay } from './score.js';
import { READ_INTENTS } from '../intents.js';
import { ALERT_CASES, ALERT_THRESHOLDS } from './alertCases.js';
import { evaluateAlerts, runAlertReplay } from './alertScore.js';
import { BRIEF_CASES, BRIEF_THRESHOLDS } from './briefCases.js';
import { evaluateBriefs, runBriefReplay } from './briefScore.js';
import { SCENE_CASES, SCENE_THRESHOLDS } from './sceneCases.js';
import { evaluateScenes, runSceneReplay } from './sceneScore.js';

installLaneAuth(); // the door's bearer (PET-1342)
const url = process.env.LAB_OLLAMA_URL ?? 'http://192.168.50.246:11434';
const model = process.env.LAB_MODEL ?? 'qwen3:8b';
const gateway = gatewayFromEnv(process.env.LLM_GATEWAY_URL, process.env.LLM_GATEWAY_TOKEN, process.env.LLM_GATEWAY_JOBS);
const tools = [...new Set(Object.values(READ_INTENTS).flatMap((i) => i.tools))];
const caller = ollamaCaller(url, 8192, fetch, gateway);
const results = await runReplay(CASES, tools, caller, model);
const e = evaluate(results, THRESHOLDS);
for (const r of results) console.log(`${r.plan?.intent === r.case.intent ? 'ok  ' : 'MISS'} ${String(r.ms).padStart(5)} ms  ${r.case.question}  -> ${r.plan ? `${r.plan.intent} ${r.plan.title ?? ''}` : `unparsed (${r.why ?? 'no reason'})`}`);
console.log(`examined ${e.examined} cases on ${model} via ${gateway ? 'the gateway' : 'Ollama direct'}`);
console.log(JSON.stringify(e.metrics));
for (const f of e.failures) console.log(`FAIL: ${f}`);

// The alert skill, on fixtures for its reads. It gates LAB_SKILL_ALERT, as the plan set gates LAB_MACHINE.
const alertResults = await runAlertReplay(ALERT_CASES, caller, model);
const a = evaluateAlerts(alertResults, ALERT_THRESHOLDS);
for (const r of alertResults) console.log(`${r.act === r.case.act ? 'ok  ' : 'MISS'} ${String(r.ms).padStart(5)} ms  alert case ${alertResults.indexOf(r) + 1} (${r.case.why})  -> by ${r.by}, act ${String(r.act)}${r.notes.length ? `, ${r.notes.join('; ')}` : ''}`);
console.log(`examined ${a.examined} alert cases on ${model}`);
console.log(JSON.stringify(a.metrics));
for (const f of a.failures) console.log(`FAIL: ${f}`);

// The brief skill, on a fixture for the overview. It gates LAB_SKILL_BRIEF.
const briefResults = await runBriefReplay(BRIEF_CASES, caller, model);
const b = evaluateBriefs(briefResults, BRIEF_THRESHOLDS);
for (const r of briefResults) console.log(`${r.case.mustSay.every((w) => r.brief.toLowerCase().includes(w.toLowerCase())) ? 'ok  ' : 'MISS'} ${String(r.ms).padStart(5)} ms  brief case ${briefResults.indexOf(r) + 1} (${r.case.why})  -> by ${r.by}, ${r.brief.length} characters${r.notes.length ? `, ${r.notes.join('; ')}` : ''}`);
console.log(`examined ${b.examined} brief cases on ${model}`);
console.log(JSON.stringify(b.metrics));
for (const f of b.failures) console.log(`FAIL: ${f}`);
// The scene skill, on a fixture for the change feed. It gates LAB_SKILL_SCENE.
const sceneResults = await runSceneReplay(SCENE_CASES, caller, model);
const sc = evaluateScenes(sceneResults, SCENE_THRESHOLDS);
for (const r of sceneResults) console.log(`${r.right === r.of ? 'ok  ' : 'MISS'} ${String(r.ms).padStart(5)} ms  scene case ${sceneResults.indexOf(r) + 1} (${r.case.why})  -> by ${r.by}, ${r.right} of ${r.of} on an expected layer${r.notes.length ? `, ${r.notes.join('; ')}` : ''}`);
console.log(`examined ${sc.examined} scene cases on ${model}`);
console.log(JSON.stringify(sc.metrics));
for (const f of sc.failures) console.log(`FAIL: ${f}`);
process.exit(e.pass && a.pass && b.pass && sc.pass ? 0 : 1);

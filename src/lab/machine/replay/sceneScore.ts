/** Runs the scene skill's replay set on a model, with a fixture for the change feed, and scores it. Pure apart from the model call. */
import { z } from 'zod';
import type { CallModel } from '../../agent.js';
import type { LabTool } from '../../tools/index.js';
import { assembleScene, sceneSkill } from '../sceneSkill.js';
import { PublicSpec } from '../sceneSpec.js';
import { runSkill } from '../skills.js';
import base from './sceneBase.json' with { type: 'json' };
import type { SCENE_THRESHOLDS, SceneCase } from './sceneCases.js';

export const sceneBase = () => PublicSpec.parse(base);

export function feedFixture(c: SceneCase): Map<string, LabTool> {
  const tool: LabTool = {
    name: 'what_changed',
    description: '',
    input: z.object({ since_days: z.number(), limit: z.number(), tagged: z.boolean() }),
    run: async () => ({
      source: `Loki change feed: ${c.changes.length} shown`,
      data: {
        events_read: c.changes.length,
        changes: c.changes.map((x, i) => ({ kind: 'change.pr_merged', eventId: `ev${i}`, at: '2026-12-22T12:00:00Z', changeId: 'CHG-0003', title: x.title, repo: x.repo, pr: i + 1, pets: [] })),
      },
    }),
  };
  return new Map([[tool.name, tool]]);
}

export interface SceneReplayResult {
  case: SceneCase;
  by: 'model' | 'template' | 'none';
  /** Changes on an expected layer, and changes in the case. */
  right: number;
  of: number;
  ms: number;
  notes: string[];
}

export async function runSceneReplay(cases: readonly SceneCase[], callModel: CallModel, model: string): Promise<SceneReplayResult[]> {
  const out: SceneReplayResult[] = [];
  for (const c of cases) {
    const start = Date.now();
    const input = { spec: sceneBase(), sinceDays: 3 };
    const r = await runSkill(sceneSkill, input, feedFixture(c), callModel, model, AbortSignal.timeout(60_000));
    const scene = assembleScene(input, r.reads, r);
    const layerOf = new Map(input.spec.nodes.map((n) => [n.id, n.layer]));
    // Only a model placement counts: the rule placing a change well says nothing about the model.
    const picks = new Map((r.by === 'model' ? (r.output?.picks ?? []) : []).map((p) => [p.ref, p.node]));
    const right = scene ? c.changes.filter((x, i) => x.layers.includes(layerOf.get(picks.get(i + 1) ?? '')!)).length : 0;
    out.push({ case: c, by: r.by, right, of: c.changes.length, ms: Date.now() - start, notes: r.notes });
  }
  return out;
}

export interface SceneEvaluation {
  examined: number;
  metrics: { parseRate: number; layerRate: number; p95Ms: number };
  failures: string[];
  pass: boolean;
}

export function evaluateScenes(results: readonly SceneReplayResult[], t: { [K in keyof typeof SCENE_THRESHOLDS]: number }): SceneEvaluation {
  const n = results.length;
  const rate = (a: number, b: number) => (b === 0 ? 0 : a / b);
  const sorted = results.map((r) => r.ms).sort((a, b) => a - b);
  const m = {
    parseRate: rate(results.filter((r) => r.by === 'model').length, n),
    layerRate: rate(results.reduce((s, r) => s + r.right, 0), results.reduce((s, r) => s + r.of, 0)),
    p95Ms: n ? sorted[Math.min(n - 1, Math.ceil(0.95 * n) - 1)]! : 0,
  };
  const failures: string[] = [];
  if (n === 0) failures.push('examined 0 scene cases: a run that read nothing is not a pass');
  else {
    if (m.parseRate < t.parseRate) failures.push(`scene parse rate ${m.parseRate.toFixed(2)} is below ${t.parseRate}`);
    if (m.layerRate < t.layerRate) failures.push(`scene expected layers ${m.layerRate.toFixed(2)} is below ${t.layerRate}`);
    if (m.p95Ms > t.p95Ms) failures.push(`scene p95 latency ${m.p95Ms} ms is above ${t.p95Ms}`);
  }
  return { examined: n, metrics: m, failures, pass: failures.length === 0 };
}

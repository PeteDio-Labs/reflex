/**
 * The plan state's output and the validate state.
 *
 * ⚠ VALIDATE IS CODE. It trusts nothing in the plan. It keeps only tools the intent allows,
 * adds a required tool the model left out, and drops a year the user never typed. This is where
 * three of the 2026-12-06 failures stop: a year Qwen invented ("The Runner" 2019), a missing-title
 * question that skipped the doctor, and a tool named for a different job.
 */
import { z } from 'zod';
import { ALL_INTENTS, READ_INTENTS, SEASON_TOOLS, TITLE_TOOLS, isReadIntent } from './intents.js';

// A small model often writes a step as a bare tool name. Code writes the arguments anyway, so both forms are one step.
const Step = z.preprocess(
  (v) => (typeof v === 'string' ? { tool: v } : v),
  z.object({ tool: z.string().min(1).max(60), args: z.record(z.string(), z.unknown()).default({}) }),
);
const AskUser = z.object({
  question: z.string().min(3).max(200),
  options: z.array(z.object({ label: z.string().min(1).max(40), reply: z.string().min(3).max(200) })).min(2).max(4),
});
// A small model writes "title": "" or null for a field it has nothing for. That is the same as leaving it out.
const dropEmpty = (v: unknown): unknown => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
  return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null && !(typeof x === 'string' && x.trim() === '')));
};
export const PlanSchema = z.preprocess(dropEmpty, z.object({
  intent: z.enum(ALL_INTENTS),
  title: z.string().min(1).max(200).optional(),
  year: z.number().int().min(1888).max(2200).optional(),
  season: z.number().int().min(0).max(100).optional(),
  steps: z.array(Step).max(6).default([]),
  ask_user: AskUser.optional(),
}));
export type Plan = z.infer<typeof PlanSchema>;

/**
 * The shape Ollama's `format` holds the plan reply to (PET-995). It fixes the keys and their types. `PlanSchema`
 * above stays the check: a gateway or a model that ignores the shape still meets the same parse.
 */
export const PLAN_JSON_SCHEMA = {
  type: 'object',
  properties: {
    intent: { type: 'string', enum: [...ALL_INTENTS] },
    title: { type: 'string' },
    year: { type: 'integer' },
    season: { type: 'integer' },
    steps: { type: 'array', items: { type: 'string' } },
    ask_user: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        options: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, reply: { type: 'string' } }, required: ['label', 'reply'] } },
      },
      required: ['question', 'options'],
    },
  },
  // Only intent. The grammar writes required keys first, so requiring steps would force it ahead of title.
  required: ['intent'],
} as const;

/** The first JSON object in the text, in a fence or in prose. Null when there is none or it is not a plan. */
export function parsePlan(text: string): Plan | null {
  const start = text.indexOf('{');
  if (start < 0) return null;
  for (let end = text.lastIndexOf('}'); end > start; end = text.lastIndexOf('}', end - 1)) {
    try {
      const parsed = PlanSchema.safeParse(JSON.parse(text.slice(start, end + 1)));
      return parsed.success ? parsed.data : null;
    } catch {
      // A shorter slice may still be the object.
    }
  }
  return null;
}

/** Drops a trailing year from a title unless the user typed that very year ("Blade Runner 2049"). */
/** Why a reply is not a plan, in a few words and without the reply's own text. For the replay's log. */
export function explainPlanFailure(text: string): string {
  const start = text.indexOf('{');
  if (start < 0) return 'no JSON object in the reply';
  for (let end = text.lastIndexOf('}'); end > start; end = text.lastIndexOf('}', end - 1)) {
    try {
      const parsed = PlanSchema.safeParse(JSON.parse(text.slice(start, end + 1)));
      if (parsed.success) return 'valid plan';
      return `schema: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || '(root)'} ${i.message}`.slice(0, 80)).join('; ')}`;
    } catch {
      // A shorter slice may still be the object.
    }
  }
  return 'JSON object does not parse';
}

const stripYear = (t: string, question: string): string => {
  const m = /\s*\(?\b(1[89]\d\d|2[01]\d\d)\b\)?\s*$/.exec(t);
  if (!m || new RegExp(`\\b${m[1]}\\b`).test(question)) return t;
  return t.slice(0, m.index).trim() || t;
};

export function validatePlan(plan: Plan, question: string, available: ReadonlySet<string>): { plan: Plan; notes: string[] } {
  const notes: string[] = [];
  const out: Plan = { ...plan, steps: [] };
  // A year counts only when the user typed it.
  if (plan.year !== undefined && !new RegExp(`\\b${plan.year}\\b`).test(question)) {
    delete out.year;
    notes.push(`dropped year ${plan.year}: the question does not contain it`);
  }
  // The title is cleaned for every intent, so a write intent that is handed back carries a clean one too.
  if (out.title) out.title = stripYear(out.title, question);
  const spec = READ_INTENTS[plan.intent];
  if (!spec) return { plan: out, notes };
  // A year inside the title counts when the user typed that very year ("Blade Runner 2049"). The model's own `year` field does not.
  // ⚠ THE MODEL NAMES TOOLS, CODE WRITES ARGUMENTS. The plan prompt shows no tool schema, so an
  // argument the model wrote would be a guess. Each step's args come from the plan's title and season.
  const seen = new Set<string>();
  const argsFor = (tool: string): Record<string, unknown> => ({
    ...(TITLE_TOOLS.includes(tool) && out.title ? { title: out.title } : {}),
    ...(SEASON_TOOLS.includes(tool) && out.season !== undefined && out.title ? { season: out.season } : {}),
  });
  const add = (tool: string, why: string) => {
    if (!available.has(tool) || seen.has(tool)) return;
    if (TITLE_TOOLS.includes(tool) && !out.title && tool !== 'ask_doctor') { notes.push(`dropped ${tool}: it needs a title and the plan has none`); return; }
    seen.add(tool);
    out.steps.push({ tool, args: argsFor(tool) });
    if (why) notes.push(why);
  };
  for (const s of plan.steps) {
    if (!available.has(s.tool)) { notes.push(`dropped ${s.tool}: not a tool`); continue; }
    if (!spec.tools.includes(s.tool)) { notes.push(`dropped ${s.tool}: not allowed for ${plan.intent}`); continue; }
    add(s.tool, '');
  }
  if (out.steps.length === 0) for (const d of spec.defaults) add(d, `added ${d}: the plan named no read`);
  for (const req of spec.required) add(req, `added ${req}: required for ${plan.intent}`);
  // Required tools run first.
  out.steps.sort((a, b) => Number(spec.required.includes(b.tool)) - Number(spec.required.includes(a.tool)));
  return { plan: out, notes };
}

export { isReadIntent };

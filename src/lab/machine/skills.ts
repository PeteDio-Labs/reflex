/**
 * The skill table and the loop every gathered skill runs (PET-995).
 *
 *   route (code: the skill's allowed reads) -> gather (code runs the reads, no model)
 *     -> word (the model, no tools, JSON out) -> check (code) -> the answer, or the skill's template
 *
 * A skill is one job with one way in: a chat question, an alert, or a schedule. The media machine in
 * machine.ts is the `planned` kind, where the model names an intent first. A `gathered` skill needs
 * no plan, because code already knows which reads an alert or a brief needs.
 *
 * ⚠ THE MODEL GETS NO TOOLS AND PICKS NO READ. `allowed` is the whole list a skill may read, and
 * `read` refuses anything outside it, so a skill's gather code cannot reach a tool its row lacks.
 * ⚠ A TOOL ERROR NEVER REACHES THE MODEL AS TEXT. It gets a class, as in the media machine.
 * ⚠ THE MODEL'S WORDS ARE CHECKED AGAINST THE EVIDENCE. A number the evidence does not hold, or a
 * tool name, replaces the model's answer with the skill's template, which code builds from the reads.
 * ⚠ ONE MODEL CALL, ONE RETRY when the reply does not parse. A model that is down gives the template.
 */
import { callTool, type LabTool } from '../tools/index.js';
import type { CallModel } from '../agent.js';
import { currentRequestId } from '../../utils/requestId.js';
import { classifyError, type StepRecord } from './check.js';

const RESULT_CHARS = 2500;
const MAX_ERROR_CHARS = 300;

/** How a skill starts, and whether the model plans (`planned`) or code gathers (`gathered`). */
export interface SkillRow {
  name: string;
  trigger: 'chat' | 'alert' | 'schedule';
  kind: 'planned' | 'gathered';
  /** The environment variable that turns it on. Every skill ships off. */
  switch: string;
  what: string;
}

/**
 * Every skill Pulse has. Add a row with the skill: skills.test.ts checks that the alert skill's row
 * matches it and that no two rows share a name or a switch.
 */
export const SKILLS: readonly SkillRow[] = [
  { name: 'media', trigger: 'chat', kind: 'planned', switch: 'LAB_MACHINE', what: 'Answers a media question: plan, validate, act, check, report (machine.ts).' },
  { name: 'alert', trigger: 'alert', kind: 'gathered', switch: 'LAB_SKILL_ALERT', what: 'Explains one Kuma DOWN from the monitors, the guest and the last changes (alertSkill.ts).' },
  { name: 'scene', trigger: 'chat', kind: 'gathered', switch: 'LAB_SKILL_SCENE', what: 'Puts the lab\'s recent changes on the public 3D scene spec (sceneSkill.ts).' },
  { name: 'brief', trigger: 'schedule', kind: 'gathered', switch: 'LAB_SKILL_BRIEF', what: 'Sends a spoken-style morning DM, only on a morning when something needs Pedro (briefSkill.ts).' },
];

/** One read a skill asked for, with its parsed data when the tool returned JSON. */
export interface Evidence extends StepRecord {
  json?: unknown;
}

export type Read = (tool: string, args: Record<string, unknown>) => Promise<Evidence>;

export interface GatheredSkill<I, O> {
  name: string;
  /** The only tools this skill may read. */
  allowed: readonly string[];
  maxTokens: number;
  /** The most bytes one read returns, when the default cap would cut what the skill parses. */
  resultBytes?: number;
  system: string;
  /** The JSON shape `parse` reads, sent as the model's `format`. Without it the model is only held to JSON. */
  schema?: Record<string, unknown>;
  /** Runs the reads. Code writes every argument. */
  gather(input: I, read: Read): Promise<void>;
  /**
   * A reason to stop after the reads with no answer and no model call, or null to go on. The brief uses it:
   * a morning when nothing needs Pedro sends nothing. The reason is logged, so silence still says what was read.
   */
  quiet?(input: I, evidence: readonly Evidence[]): string | null;
  /** The input as the model sees it, with anything code worked out from the reads. The loop adds the evidence. */
  describe(input: I, evidence: readonly Evidence[]): Record<string, unknown>;
  parse(text: string): O | null;
  /** The text of an answer that the check reads. */
  words(output: O): string;
  /** Built by code from the evidence. Null when the evidence supports no answer. */
  template(input: I, evidence: readonly Evidence[]): O | null;
  /**
   * Facts code worked out from the reads, for the caller to act on, such as the one guest a restart card may name.
   * ⚠ THE MODEL NEVER WRITES THIS. It comes from evidence only, and the caller decides what it may do with it.
   */
  offer?(input: I, evidence: readonly Evidence[]): unknown;
}

export interface SkillResult<O> {
  /** The reads as the loop kept them, for a caller that assembles its answer from them. Never sent to a client. */
  reads: readonly Evidence[];
  /** Null when the model gave nothing usable and the template had nothing to say. */
  output: O | null;
  by: 'model' | 'template' | 'none';
  /** What was read, one line per read, for the reader. Never a tool's error text. */
  evidence: string[];
  toolCalls: Array<{ name: string; ok: boolean }>;
  toolErrors: Array<{ name: string; error: string }>;
  modelCalls: number;
  notes: string[];
  /** What the skill's `offer` hook read out of the evidence. Absent when the skill has none or the reads gave nothing. */
  offer?: unknown;
}

export interface SkillEvent {
  skill: string;
  state: 'gather' | 'word' | 'check';
  requestId?: string;
  [k: string]: unknown;
}

const plainTool = (tool: string): string => tool.replace(/_/g, ' ');
const textOf = (res: { content: Array<{ type: string; text?: string }> }): string => res.content.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('\n').trim();

/** Numbers in `said` that `known` does not hold. A model that invents "3 monitors" or "guest 240" is caught here. */
export function unsupportedNumbers(said: string, known: string): string[] {
  const have = new Set(known.match(/\d+(?:\.\d+)?/g) ?? []);
  return [...new Set(said.match(/\d+(?:\.\d+)?/g) ?? [])].filter((n) => !have.has(n));
}

/** One line per read, in plain words: the tool's own source line, or the class of its failure. */
export function evidenceLines(evidence: readonly Evidence[]): string[] {
  return evidence.map((e) => (e.ok ? (e.source ?? `${plainTool(e.tool)} read`) : `could not read ${plainTool(e.tool)}: ${e.failed}`));
}

export async function runSkill<I, O>(
  skill: GatheredSkill<I, O>,
  input: I,
  tools: Map<string, LabTool>,
  callModel: CallModel,
  model: string,
  signal?: AbortSignal,
  onState?: (e: SkillEvent) => void,
): Promise<SkillResult<O>> {
  const evidence: Evidence[] = [];
  const toolCalls: SkillResult<O>['toolCalls'] = [];
  const toolErrors: SkillResult<O>['toolErrors'] = [];
  const notes: string[] = [];
  let modelCalls = 0;
  const emit = (state: SkillEvent['state'], detail: Record<string, unknown> = {}) => onState?.({ skill: skill.name, state, requestId: currentRequestId(), ...detail });

  const read: Read = async (name, args) => {
    let rec: Evidence;
    const tool = skill.allowed.includes(name) ? tools.get(name) : undefined;
    if (signal?.aborted) {
      rec = { tool: name, ok: false, failed: 'timeout' };
    } else if (!tool) {
      // Not in the skill's row, or not configured on this host. Either way no read ran.
      rec = { tool: name, ok: false, failed: 'other' };
      toolErrors.push({ name, error: skill.allowed.includes(name) ? 'the tool is not configured' : `the ${skill.name} skill may not read ${name}` });
    } else {
      const r = await callTool(tool, args, skill.resultBytes);
      if (r.ok) {
        // The regex stops at an escaped quote, so it is only the fallback for a capped result that does not parse.
        let src = /"source":\s*"([^"]{0,200})/.exec(r.text)?.[1];
        let json: unknown;
        try {
          const parsed = JSON.parse(r.text) as { source?: unknown; data?: unknown };
          json = parsed.data;
          if (typeof parsed.source === 'string') src = parsed.source.slice(0, 200);
        } catch {
          // A capped result may not parse. The text still reaches the model, cut.
        }
        rec = { tool: name, ok: true, source: src, data: r.text.slice(0, RESULT_CHARS), ...(json === undefined ? {} : { json }) };
      } else {
        rec = { tool: name, ok: false, failed: classifyError(r.error) };
        toolErrors.push({ name, error: r.error.slice(0, MAX_ERROR_CHARS) });
      }
    }
    toolCalls.push({ name, ok: rec.ok });
    evidence.push(rec);
    return rec;
  };

  await skill.gather(input, read);
  emit('gather', { ran: evidence.length, failed: evidence.filter((e) => !e.ok).map((e) => ({ tool: e.tool, class: e.failed })) });

  const lines = (): string[] => evidenceLines(evidence);
  const offerOf = (): { offer?: unknown } => {
    const o = skill.offer?.(input, evidence);
    return o === undefined || o === null ? {} : { offer: o };
  };
  const fallback = (why: string): SkillResult<O> => {
    notes.push(why);
    const output = skill.template(input, evidence);
    emit('check', { by: output ? 'template' : 'none', why });
    return { output, by: output ? 'template' : 'none', reads: evidence, evidence: lines(), toolCalls, toolErrors, modelCalls, notes, ...offerOf() };
  };

  const quiet = skill.quiet?.(input, evidence) ?? null;
  if (quiet !== null) {
    notes.push(quiet);
    emit('check', { by: 'none', why: quiet });
    return { output: null, by: 'none', reads: evidence, evidence: lines(), toolCalls, toolErrors, modelCalls, notes };
  }

  // No read at all is nothing to word. The model would only guess.
  if (!evidence.some((e) => e.ok)) return fallback('no read succeeded, so the model was not asked');

  const described = skill.describe(input, evidence);
  const payload = JSON.stringify({
    ...described,
    evidence: evidence.map((e) => (e.ok ? { tool: e.tool, ok: true, source: e.source, untrustedData: e.data } : { tool: e.tool, ok: false, failed: e.failed })),
  });
  let output: O | null = null;
  let said = '';
  for (let attempt = 0; attempt < 2 && !output; attempt++) {
    if (signal?.aborted) return fallback('the deadline passed before the model answered');
    emit('word', { attempt: attempt + 1 });
    modelCalls++;
    try {
      const res = await callModel(
        {
          model,
          max_tokens: skill.maxTokens,
          format: skill.schema ?? 'json',
          system: [{ type: 'text', text: skill.system }],
          messages: [{ role: 'user', content: payload }, ...(attempt ? [{ role: 'user', content: 'That was not valid JSON in the shape asked for. Reply with the JSON object only.' }] : [])],
        },
        signal,
      );
      said = textOf(res);
      output = skill.parse(said);
    } catch (err) {
      return fallback(signal?.aborted ? 'the deadline passed inside the model call' : `the model call failed (${(err as Error)?.name ?? 'unknown'})`);
    }
  }
  if (!output) return fallback('the model reply did not parse twice');

  const words = skill.words(output);
  // What the model may repeat: the input it was shown and what the reads returned.
  const known = `${JSON.stringify(described)} ${evidence.map((e) => `${e.source ?? ''} ${e.data ?? ''}`).join(' ')}`;
  const invented = unsupportedNumbers(words, known);
  if (invented.length) return fallback(`the model wrote ${invented.length} number(s) the evidence does not hold`);
  const lower = words.toLowerCase();
  // A parser may strip the underscore (triage's does), so the joined form counts as the name too.
  if ([...tools.keys(), 'tool_call'].some((t) => [t.toLowerCase(), t.toLowerCase().replace(/_/g, '')].some((n) => new RegExp(`\\b${n}\\b`).test(lower)))) return fallback('the model named a tool');

  emit('check', { by: 'model' });
  return { output, by: 'model', reads: evidence, evidence: lines(), toolCalls, toolErrors, modelCalls, notes, ...offerOf() };
}

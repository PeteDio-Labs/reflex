/**
 * The propose state for writes (PET-995). For a download or a subtitle ask, code calls `request_action` with the
 * plan's title and answers with the card, in place of the 20-tool loop.
 *
 * ⚠ NOTHING RUNS HERE. `request_action` resolves one library item, dry runs, and returns a card a tap runs.
 * ⚠ WHEN IN DOUBT, HAND BACK. Replace, update, a typed year, a season this code cannot read, or a refusal
 * all go to the original loop, which holds the nuance.
 */
import { callTool, type LabTool } from '../tools/index.js';
import type { Proposal } from '../tools/propose.js';
import type { Plan } from './plan.js';

export const CARD_INTENTS: readonly string[] = ['download', 'subtitles'];

/** The arguments for request_action, or null when the original loop should take the question. */
export function cardArgs(intent: string, plan: Plan, question: string): { action: string; title: string; season?: number } | null {
  if (!CARD_INTENTS.includes(intent) || !plan.title || plan.year !== undefined) return null;
  if (intent !== 'download') return { action: intent, title: plan.title };
  // A season counts only when the question says that very one. A model that invents one would narrow the search.
  const said = plan.season !== undefined && new RegExp(`(?:\\bseason\\s*|\\bs)0*${plan.season}(?!\\d)`, 'i').test(question);
  if (!said && /\bseasons?\b|\bs\d/i.test(question)) return null;
  return { action: intent, title: plan.title, ...(said ? { season: plan.season } : {}) };
}

/** The card for those arguments, or null when request_action gave none. A "choose" card asks which title. */
export async function writeCard(search: LabTool, args: { action: string; title: string; season?: number }): Promise<{ proposal: Proposal; answer: string } | null> {
  const r = await callTool(search, args);
  if (!r.ok) return null;
  try {
    const p = (JSON.parse(r.text) as { data?: { proposal?: Proposal } }).data?.proposal;
    if (!p || typeof p !== 'object') return null;
    if (p.action === 'choose') return { proposal: p, answer: p.label };
    return p.action === args.action && p.confirm === true ? { proposal: p, answer: `${p.label}. Tap Confirm to run it.` } : null;
  } catch {
    return null;
  }
}

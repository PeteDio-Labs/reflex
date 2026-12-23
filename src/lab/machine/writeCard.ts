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

export interface CardArgs { action: string; title: string; season?: number; kind?: 'series' | 'movie' }

/** Lower case, with every run of punctuation as one space, so "Andor:" and "andor" read as one. */
const plain = (s: string): string => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;

/**
 * The arguments for request_action, or null when the original loop should take the question.
 * `earlier` is what the user said before, so a title from the last turn still counts.
 */
export function cardArgs(intent: string, plan: Plan, question: string, earlier = ''): CardArgs | null {
  if (!CARD_INTENTS.includes(intent) || !plan.title || plan.year !== undefined) return null;
  // The model can copy a title from its prompt or make one up. Only words the user typed become a card.
  if (!plain(`${earlier} ${question}`).includes(plain(plan.title))) return null;
  // The rest is read without the title, so "Blade Runner 2049" or "The Truman Show" says nothing about a year or a kind.
  const rest = plain(question).replace(plain(plan.title), ' ');
  // A year picks between two films, and an episode is narrower than a season. The original loop handles both.
  if (/ (1[89]|2[01])\d\d | episodes? | s\d+ ?e\d+ | e\d+ /.test(rest)) return null;
  const movie = / (movie|film) /.test(rest);
  const series = / (series|show) /.test(rest);
  // A choose card's reply names the kind ("Download the series Fargo"), and it must reach the library.
  const kind = movie === series ? {} : { kind: movie ? ('movie' as const) : ('series' as const) };
  if (intent !== 'download') return { action: intent, title: plan.title, ...kind };
  // A season counts only when the question says that very one. A model that invents one would narrow the search.
  const said = plan.season !== undefined && new RegExp(` (season |s)0*${plan.season} `).test(rest);
  if (!said && / seasons? | s\d/.test(rest)) return null;
  return { action: intent, title: plan.title, ...(said ? { season: plan.season } : {}), ...kind };
}

/** The card for those arguments, or null when request_action gave none. A "choose" card asks which title. */
export async function writeCard(search: LabTool, args: CardArgs): Promise<{ proposal: Proposal; answer: string } | null> {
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

/**
 * The reviewer exam (PET-1368, PET-1369, CHG-0040): do our reviewers catch bugs that already got past review?
 *
 * A `block` case is a merged commit whose bug a later commit fixed. A `clean` case is a merged commit whose
 * files nobody has had to fix since. "Clean" means no known bug, not proof of none, so a false alarm on one is
 * worth reading before you count it against a reviewer.
 *
 * ⚠ A PROMPT HOLDS THE DIFF ONLY. `files`, `words`, `why` and `expect` score a reply and never reach a model
 * (Pedro's rule on Claude-written text, and PET-899).
 */
import { HOSTED_SYSTEM } from '../desk/hosted.js';
import { buildPrompt, parseDiff, splitDiff, type ReplayPrompt } from './split.js';
import { parseVerdict } from '../desk/qwen.js';

export const REVIEWERS = ['qwen', 'haiku'] as const;
export type Reviewer = (typeof REVIEWERS)[number];
/** Qwen reads parts the size the desk's record-only pass sends. The gateway takes 20,000 characters for a hosted prompt. */
export const PART_CHARS: Record<Reviewer, number> = { qwen: 9_000, haiku: 18_000 };

export interface ExamCase {
  id: string;
  repo: string;
  sha: string;
  expect: string;
  /** Block cases only: the bug's files, and a pattern a reply uses when it names the bug. */
  files?: string[];
  words?: string;
}

export function examPrompts(reviewer: Reviewer, diff: string): ReplayPrompt[] {
  const paths = parseDiff(diff).map((f) => f.path);
  const prompts = splitDiff(diff, PART_CHARS[reviewer]).map((c) => buildPrompt('(withheld)', c, paths));
  return reviewer === 'haiku' ? prompts.map((p) => ({ system: HOSTED_SYSTEM, prompt: p.prompt.slice(0, 20_000) })) : prompts;
}

export interface ExamResult {
  verdict: 'block' | 'clean' | 'unreadable';
  /** One part blocked, and that same reply names a bug file and uses one of the case's words. */
  named: boolean;
}

export function judge(c: ExamCase, replies: string[]): ExamResult {
  const verdicts = replies.map(parseVerdict);
  const verdict = verdicts.includes('block') ? 'block' : verdicts.every((v) => v === 'clean') && verdicts.length ? 'clean' : 'unreadable';
  const words = c.words ? new RegExp(c.words, 'i') : null;
  const named = !!words && replies.some((r, i) => {
    if (verdicts[i] !== 'block') return false;
    const findings = r.split('\n').slice(1).join('\n');
    return (c.files ?? []).some((f) => findings.includes(f.split('/').pop()!)) && words.test(findings);
  });
  return { verdict, named };
}

export interface ExamRow extends ExamResult {
  reviewer: Reviewer;
  id: string;
  expect: string;
}

/** One line per reviewer. "Always block" catches every bug and raises every false alarm, so read both numbers. */
export function examTally(rows: ExamRow[]): string {
  return REVIEWERS.map((reviewer) => {
    const of = (expect: string) => rows.filter((r) => r.reviewer === reviewer && r.expect === expect);
    const bugs = of('block');
    const clean = of('clean');
    const none = [...bugs, ...clean].filter((r) => r.verdict === 'unreadable').length;
    return `${reviewer}: blocked ${bugs.filter((r) => r.verdict === 'block').length} of ${bugs.length} buggy changes and named the bug in ${bugs.filter((r) => r.named).length}, blocked ${clean.filter((r) => r.verdict === 'block').length} of ${clean.length} clean ones, no word on ${none}`;
  }).join('\n');
}

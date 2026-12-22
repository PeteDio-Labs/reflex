/**
 * The review types of section 5 of the vault working agreement (CHG-0024, PET-1223).
 * The desk stamps one on each review it records, so a record says "R2 Trust boundary, stand-in"
 * and a reader does not have to guess. R3 (second opinion), R4 (false-claim check) and R6
 * (Qwen Code, experimental) are not decided by the desk and are never stamped here.
 */
import type { ReviewedBy } from './decide.js';

export type ReviewType = 'R0' | 'R1' | 'R2' | 'R5';

export interface StampedType {
  type: ReviewType;
  name: string;
  /** True when Claude reviewed a tier 2 PR because Codex was out. */
  standIn: boolean;
}

const NAMES: Record<ReviewType, string> = {
  R0: 'Checks only',
  R1: 'Standard',
  R2: 'Trust boundary',
  R5: 'Fallback',
};

/** Picks the type from the tier and the reviewer that decided the merge. */
export function reviewTypeOf(tier: number, by: ReviewedBy): StampedType {
  let type: ReviewType;
  let standIn = false;
  if (by === 'qwen' || by === 'ci') type = 'R5';
  else if (tier >= 2) {
    type = 'R2';
    standIn = by === 'claude';
  } else if (tier === 0 && by !== 'codex') type = 'R0';
  else type = 'R1';
  return { type, name: NAMES[type], standIn };
}

/** The text for the approval and the comment: `R2 Trust boundary, stand-in`. */
export function reviewTypeLabel(tier: number, by: ReviewedBy): string {
  const s = reviewTypeOf(tier, by);
  return `${s.type} ${s.name}${s.standIn ? ', stand-in' : ''}`;
}

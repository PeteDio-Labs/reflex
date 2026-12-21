import { describe, expect, it } from 'bun:test';
import { reviewTypeLabel, reviewTypeOf } from './review-type.js';

describe('reviewTypeOf', () => {
  it('stamps R1 on a tier 1 Claude or Codex review', () => {
    expect(reviewTypeOf(1, 'claude').type).toBe('R1');
    expect(reviewTypeOf(1, 'codex').type).toBe('R1');
  });
  it('stamps R2 on tier 2 and marks a Claude review as a stand-in', () => {
    expect(reviewTypeOf(2, 'codex')).toEqual({ type: 'R2', name: 'Trust boundary', standIn: false });
    expect(reviewTypeLabel(2, 'claude')).toBe('R2 Trust boundary, stand-in');
  });
  it('stamps R5 on a Qwen or CI fallback', () => {
    expect(reviewTypeOf(1, 'qwen').type).toBe('R5');
    expect(reviewTypeOf(0, 'ci').type).toBe('R5');
  });
  it('stamps R0 on a tier 0 PR a Claude review cleared', () => {
    expect(reviewTypeLabel(0, 'claude')).toBe('R0 Checks only');
  });
});

/**
 * Reads a pull request diff that is too long for one Qwen prompt, in parts (CHG-0027).
 *
 * ⚠ FOR THE RECORD-ONLY PASS. The fallback pass that can clear a merge keeps `too-large`: a model
 * that reads one part at a time cannot see a bug that needs two of them, so its word must not merge.
 *
 * The parts are the ones `src/review-replay` builds, so a score on those cases is a score of this pass.
 */
import { splitDiff } from '../review-replay/split.js';
import type { QwenVerdict } from './decide.js';
import type { QwenReviewer } from './qwen.js';

export interface SplitSettings {
  /** A diff longer than this is split. It is the one-prompt limit of the inner reviewer. */
  maxDiffChars: number;
  /** The size of each part, under `maxDiffChars`. */
  partChars: number;
  /** A diff that needs more parts is not read: it would hold the one record-only slot too long. */
  maxParts: number;
}

export const SPLIT: Omit<SplitSettings, 'maxDiffChars'> = { partChars: 9_000, maxParts: 16 };

export function splittingReviewer(inner: QwenReviewer, s: SplitSettings, log: (line: string) => void = () => {}): QwenReviewer {
  return {
    async review({ title, diff }) {
      if (diff.length <= s.maxDiffChars) return inner.review({ title, diff });
      const chunks = splitDiff(diff, s.partChars);
      // Text with no `diff --git` line splits into nothing, and nothing read is never clean.
      if (!chunks.length || chunks.length > s.maxParts) return 'too-large';
      const files = [...new Set(chunks.flatMap((c) => c.files))];
      const seen: QwenVerdict[] = [];
      for (const c of chunks) {
        const verdict = await inner.review({ title, diff: c.text, part: { index: c.index, total: c.total, files } });
        seen.push(verdict);
        // One block blocks the whole diff, so the other parts cannot change the word.
        if (verdict === 'block') break;
      }
      const word = seen.includes('block') ? 'block' : seen.every((v) => v === 'clean') ? 'clean' : seen.includes('too-large') ? 'too-large' : 'unreadable';
      log(`read ${seen.length} of ${chunks.length} parts of a ${diff.length} character diff: ${word}`);
      return word;
    },
  };
}

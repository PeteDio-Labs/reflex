/**
 * Scores Qwen's recorded verdicts against another reviewer's verdict on the same head (PET-1237).
 *
 * The reference is Codex when it gave a verdict on that head, and Claude otherwise. Labels only: this reads
 * repo, PR, head, reviewer and verdict, so no review text can reach a score or a prompt (PET-899).
 *
 * ⚠ READ `alwaysBlock` BESIDE `agree`. A model that agrees less often than "always block" tells you nothing.
 */
export interface Scored {
  at: string;
  repo: string;
  pr: number;
  headSha: string;
  reviewer: string;
  state: string;
  verdict: string | null;
}

export interface Score {
  /** Heads with a Qwen verdict. */
  heads: number;
  /** Of those, heads where Qwen gave no word: too large or unreadable. */
  noWord: number;
  /** Of the rest, heads no reference reviewer gave a verdict on. */
  noReference: number;
  /** Heads compared. */
  paired: number;
  agree: number;
  /** Both blocked. */
  caught: number;
  /** The reference blocked and Qwen passed it. */
  missed: number;
  /** Qwen blocked and the reference passed it. */
  falseAlarm: number;
  /** What "always block" and "always clean" would have agreed on, over the same heads. */
  alwaysBlock: number;
  alwaysClean: number;
  byReference: { codex: number; claude: number };
}

const WORDS: Record<string, 'clean' | 'block'> = {
  'no-blocking': 'clean', clean: 'clean', approve: 'clean',
  'changes-requested': 'block', changes_requested: 'block', block: 'block', findings: 'block', flag: 'block', escalate: 'block',
};

export function scoreReviews(reviews: Scored[]): Score {
  // The newest finished word per head and reviewer.
  const newest = new Map<string, Scored>();
  for (const r of reviews) {
    if (r.state !== 'done' || !r.verdict) continue;
    const reviewer = r.reviewer === 'claude-standin' ? 'claude' : r.reviewer;
    const key = `${r.repo}#${r.pr}@${r.headSha.slice(0, 12)}|${reviewer}`;
    const cur = newest.get(key);
    if (!cur || Date.parse(r.at) > Date.parse(cur.at)) newest.set(key, r);
  }
  const score: Score = { heads: 0, noWord: 0, noReference: 0, paired: 0, agree: 0, caught: 0, missed: 0, falseAlarm: 0, alwaysBlock: 0, alwaysClean: 0, byReference: { codex: 0, claude: 0 } };
  for (const [key, r] of newest) {
    const [head, reviewer] = key.split('|') as [string, string];
    if (reviewer !== 'qwen') continue;
    score.heads++;
    const qwen = WORDS[r.verdict!];
    if (!qwen) {
      score.noWord++;
      continue;
    }
    const ref = (['codex', 'claude'] as const).map((by) => ({ by, word: WORDS[newest.get(`${head}|${by}`)?.verdict ?? ''] })).find((x) => x.word);
    if (!ref) {
      score.noReference++;
      continue;
    }
    score.paired++;
    score.byReference[ref.by]++;
    if (qwen === ref.word) score.agree++;
    if (ref.word === 'block') {
      score.alwaysBlock++;
      if (qwen === 'block') score.caught++;
      else score.missed++;
    } else {
      score.alwaysClean++;
      if (qwen === 'block') score.falseAlarm++;
    }
  }
  return score;
}

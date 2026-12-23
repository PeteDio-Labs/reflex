/**
 * Turns review ledger lines (Hippocampus journal, tag `review`) into replay cases (CHG: shared review harness).
 *
 * ⚠ A LEDGER LINE HOLDS LABELS ONLY: repo, PR, head, reviewer, state, verdict and a P count. This module copies
 * those labels into the case file for scoring. It never builds a prompt, and no Codex text can reach one (PET-899).
 *
 * A line is `REVIEW v=1 key=value ...`. A case is one (repo, pr, head) with a finished review: a verdict other
 * than `-`. The latest finished line for a head wins. Every skipped line is counted by reason, so an empty case
 * list says why it is empty.
 */
export interface LedgerEntry {
  id?: string;
  at?: string;
  tags?: string[];
  text: string;
}
export interface LedgerCase {
  repo: string;
  pr: number;
  head: string;
  by: string;
  effort: string;
  verdict: string;
  p: number | null;
  at: string | null;
}
export interface LedgerRead {
  examined: number;
  cases: LedgerCase[];
  skipped: Record<string, number>;
}

const WORD = /^[\w.-]{1,64}$/;
// `no-blocking`, `changes-requested` and `escalate` are what the desk writes (`Verdict` in `../desk/codex.ts`).
const VERDICTS = new Set(['no-blocking', 'changes-requested', 'clean', 'findings', 'escalate', 'approve', 'flag', 'block', 'changes_requested']);

/** The writer records `p` as `p0/p1/p2/p3` counts. The case keeps the total; a single number is taken as it is. */
function count(v: string | undefined): number | null {
  if (!v || v === '-') return null;
  const n = v.split('/').map(Number).reduce((a, b) => a + b, 0);
  return Number.isFinite(n) ? n : null;
}

export function parseLine(text: string): Record<string, string> | null {
  if (!text.startsWith('REVIEW v=1 ')) return null;
  const out: Record<string, string> = {};
  for (const m of text.slice('REVIEW '.length).matchAll(/(\w+)=(\S*)/g)) out[m[1]!] = m[2]!;
  return out;
}

export function readLedger(entries: LedgerEntry[]): LedgerRead {
  const skipped: Record<string, number> = {};
  const skip = (why: string) => void (skipped[why] = (skipped[why] ?? 0) + 1);
  const byHead = new Map<string, LedgerCase>();
  for (const e of entries) {
    const f = typeof e.text === 'string' ? parseLine(e.text) : null;
    if (!f) {
      skip('not a REVIEW v=1 line');
      continue;
    }
    const pr = /^\d+$/.test(f.pr ?? '') ? Number(f.pr) : 0;
    if (!f.repo || !WORD.test(f.repo) || pr < 1 || !f.sha || !/^[0-9a-f]{6,40}$/.test(f.sha)) {
      skip('missing repo, pr or sha');
      continue;
    }
    if (!f.verdict || f.verdict === '-') {
      skip(`no verdict (state ${f.state ?? '?'})`);
      continue;
    }
    if (!VERDICTS.has(f.verdict) || !WORD.test(f.by ?? '') || !WORD.test(f.effort ?? 'unknown')) {
      skip('a label is not in the allowed set');
      continue;
    }
    const next: LedgerCase = {
      repo: f.repo, pr, head: f.sha, by: f.by ?? '?', effort: f.effort ?? '?', verdict: f.verdict,
      p: count(f.p), at: e.at ?? null,
    };
    const key = `${f.repo}#${pr}@${f.sha}@${next.by}`;
    const prev = byHead.get(key);
    if (!prev || (next.at ?? '') >= (prev.at ?? '')) byHead.set(key, next);
  }
  return { examined: entries.length, cases: [...byHead.values()], skipped };
}

export function summary(r: LedgerRead): string {
  const why = Object.entries(r.skipped).map(([k, n]) => `${n} ${k}`).join('; ') || 'none';
  const prs = new Set(r.cases.map((c) => `${c.repo}#${c.pr}`)).size;
  return `read ${r.examined} ledger lines; ${r.cases.length} finished reviews on ${prs} PRs; skipped: ${why}`;
}

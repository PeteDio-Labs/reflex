/**
 * The review ledger (CHG-0024, PET-1221): one journal entry for every review event.
 *
 * WHY. A review used to leave traces in five places that nobody read together: a GitHub comment,
 * Reflex's in-memory Codex requests, the desk's Qwen/CI table, a manual script and a thread's
 * memory. The ledger writes each event to the Hippocampus journal, tagged `review`, so a
 * restart forgets nothing and a reader can ask one place.
 *
 * ⚠ VERDICTS, COUNTS AND LINKS ONLY. Never put a Codex finding's text in a record. OpenAI's
 * terms bar using Codex output to develop competing models, and the journal feeds the nightly
 * tidy, which prompts Qwen. The desk keeps Codex's grades of Qwen in a separate store
 * (`codex-grades.ts`) for the same reason. `review-ledger.test.ts` fails if `qwen.ts` imports
 * this module.
 *
 * ⚠ A LEDGER FAILURE NEVER CHANGES A REVIEW. The writer logs and returns false. A merge or a
 * Codex request does not wait on the journal, and a missing token keeps the ledger off, loudly:
 * `DESK_LEDGER_URL` set with no token logs an error at start-up, and the desk still starts.
 *
 * A record is the entry's first line, `REVIEW v=1 key=value ...`, so a reader parses one line and
 * ignores the rest. Values hold no spaces: a word, a number, a short SHA or `-` for none.
 */
export type ReviewState = 'requested' | 'queued' | 'done' | 'failed' | 'rate_limited';

export interface ReviewRecord {
  repo: string;
  pr: number;
  /** The head the review read, 7 to 40 hex characters. A record keeps its first 12. */
  sha: string;
  /** Who reviewed: `codex`, `claude`, `claude-standin`, `qwen`, `qwen-code`, `ci`. */
  by: string;
  /** The review type, such as `R3` (see the working agreement, section 5). */
  type: string;
  state: ReviewState;
  effort?: string;
  /** `no-blocking`, `changes-requested`, `escalate` or another verdict word. */
  verdict?: string;
  /** Finding counts by severity. Counts only. */
  p?: { p0: number; p1: number; p2: number; p3: number };
  /** The review's GitHub URL. */
  url?: string;
  /** The window that refused a rate_limited run, such as `5-hour`. */
  blockedBy?: string;
  /** Which thread or process asked. */
  requestedBy?: string;
}

const TOKEN = /^[A-Za-z0-9._#:/@+-]+$/;
const SHA = /^[0-9a-f]{7,40}$/;

function val(v: string | number | undefined): string {
  if (v === undefined || v === '') return '-';
  const s = String(v).trim().replace(/\s+/g, '_');
  if (!TOKEN.test(s)) throw new Error(`review ledger: value ${JSON.stringify(s.slice(0, 40))} has characters a record may not hold`);
  return s;
}

/** The journal text for a record. Throws on a field that would break the one-line format. */
export function encodeRecord(r: ReviewRecord): string {
  if (!SHA.test(r.sha.toLowerCase())) throw new Error(`review ledger: ${r.sha.slice(0, 12)} is not a commit SHA`);
  const p = r.p ?? undefined;
  const parts = [
    'REVIEW v=1',
    `repo=${val(r.repo)}`,
    `pr=${val(r.pr)}`,
    // 12 characters, never the full 40: Hippocampus refuses any run of 40 hex characters as a credential (422).
    `sha=${val(r.sha.toLowerCase().slice(0, 12))}`,
    `by=${val(r.by)}`,
    `type=${val(r.type)}`,
    `state=${val(r.state)}`,
    `effort=${val(r.effort)}`,
    `verdict=${val(r.verdict)}`,
    `p=${p ? `${p.p0}/${p.p1}/${p.p2}/${p.p3}` : '-'}`,
    `blocked_by=${val(r.blockedBy)}`,
    `asked_by=${val(r.requestedBy)}`,
    `url=${val(r.url)}`,
  ];
  return parts.join(' ');
}

/** Parses an entry's first line back into a record, or null when it is not a v1 review record. */
export function parseRecord(text: string): ReviewRecord | null {
  const line = text.split('\n', 1)[0] ?? '';
  if (!line.startsWith('REVIEW v=1 ')) return null;
  const kv = new Map<string, string>();
  for (const part of line.slice('REVIEW v=1 '.length).split(' ')) {
    const i = part.indexOf('=');
    if (i > 0) kv.set(part.slice(0, i), part.slice(i + 1));
  }
  const get = (k: string) => {
    const v = kv.get(k);
    return v === undefined || v === '-' ? undefined : v;
  };
  const pr = Number(get('pr'));
  const repo = get('repo');
  const sha = get('sha');
  const by = get('by');
  const type = get('type');
  const state = get('state') as ReviewState | undefined;
  if (!repo || !sha || !by || !type || !state || !Number.isInteger(pr) || pr <= 0) return null;
  const pc = get('p')?.split('/').map(Number);
  const out: ReviewRecord = { repo, pr, sha, by, type, state };
  const effort = get('effort');
  if (effort) out.effort = effort;
  const verdict = get('verdict');
  if (verdict) out.verdict = verdict;
  if (pc && pc.length === 4 && pc.every((n) => Number.isInteger(n) && n >= 0)) out.p = { p0: pc[0]!, p1: pc[1]!, p2: pc[2]!, p3: pc[3]! };
  const blockedBy = get('blocked_by');
  if (blockedBy) out.blockedBy = blockedBy;
  const requestedBy = get('asked_by');
  if (requestedBy) out.requestedBy = requestedBy;
  const url = get('url');
  if (url) out.url = url;
  return out;
}

export interface ReviewLedger {
  /** Writes one record. Returns false, never throws, when the write did not land. */
  record(r: ReviewRecord): Promise<boolean>;
}

/** The ledger when DESK_LEDGER_URL is unset: it records nothing and says so in the log once. */
export const offLedger: ReviewLedger = { record: async () => false };

export interface HippocampusLedgerConfig {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  log: { info(m: string): void; warn(m: string): void };
}

/** Writes records to the Hippocampus journal (`POST /v1/journal`), tagged `review`. */
export function hippocampusLedger(cfg: HippocampusLedgerConfig): ReviewLedger {
  if (!cfg.token) throw new Error('review ledger: DESK_LEDGER_URL is set but DESK_LEDGER_TOKEN is empty');
  const f = cfg.fetch ?? fetch;
  return {
    async record(r) {
      let text: string;
      try {
        text = encodeRecord(r);
      } catch (err) {
        cfg.log.warn(`review ledger: not written, ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
      const tags = ['review', `by-${r.by}`.slice(0, 24)];
      try {
        const res = await f(new URL('/v1/journal', cfg.baseUrl).toString(), {
          method: 'POST',
          headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ text, tags }),
          redirect: 'error',
          signal: AbortSignal.timeout(cfg.timeoutMs ?? 8_000),
        });
        if (!res.ok) {
          cfg.log.warn(`review ledger: the journal answered HTTP ${res.status} for ${r.repo}#${r.pr} ${r.state}`);
          return false;
        }
        return true;
      } catch (err) {
        cfg.log.warn(`review ledger: the journal write failed for ${r.repo}#${r.pr} ${r.state}: ${String(err).slice(0, 160)}`);
        return false;
      }
    },
  };
}

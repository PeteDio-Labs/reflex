/**
 * The merge desk's settings, checked once at startup (PET-645).
 *
 * FOUR STATES, AND ONLY ONE MERGES.
 *
 *   off            DESK_MODE is empty or `off`. The desk polls nothing.
 *   misconfigured  DESK_MODE asks for the desk, but a setting is missing or malformed.
 *                  The desk polls nothing, and /health says why.
 *   dry-run        Every step runs except the approval and the merge. Each merge the
 *                  desk would make arrives as a DM that says so.
 *   on             Every check below passed, and the desk merges.
 *
 * ⚠ A BAD SETTING DISABLES THE DESK, NOT THE BOT. Throwing at startup would also stop
 * Uptime Kuma's alerts, which is the job this process exists for. The reports follow the
 * same rule (src/reports/settings.ts).
 */
import { readFileSync } from 'node:fs';

export type DeskMode = 'dry-run' | 'on';

export interface DeskSettings {
  mode: DeskMode;
  org: string;
  /** Repositories the desk watches, without the org. */
  repos: string[];
  /** GitHub logins whose PRs the desk may merge. Anyone else's PR is skipped. */
  authors: ReadonlySet<string>;
  /**
   * GitHub logins whose `Claude review:` line counts as the required review for tier 0 and 1
   * (claude-review.ts). Empty keeps the Codex-only gate, so nothing changes until it is set.
   */
  claudeReviewers: ReadonlySet<string>;
  /**
   * Repos that run no validation on a PR, by decision. Only there may a head with no check
   * at all merge without a tap; anywhere else, an empty list may be CI that never started.
   */
  noCiRepos: ReadonlySet<string>;
  /** Repositories a thread may ask Codex to review but the desk never decides, so it never merges there. */
  reviewOnlyRepos: string[];
  appId: string;
  installationId: string;
  privateKeyPem: string;
  pollMs: number;
  statePath: string;
  /** Where Codex's grades of Qwen's verdicts go (PET-899). Empty turns grading off. A file apart from `statePath`, on purpose. */
  codexGradesPath?: string;
  /** Where the tier rules live: one file on the default branch of one repository. */
  classifierRepo: string;
  classifierPath: string;
  python: string;
  /** Codex-out fallback (PET-751). Null keeps the Codex-only gate. */
  fallback?: { afterMs: number; qwen: import('./qwen.js').QwenSettings } | null;
  /** CHG-0027: Qwen also reads every open head and only records its verdict. Needs `fallback` for the reviewer. */
  qwenShadow?: boolean;
  /** CHG-0027: repos whose branch has a merge queue. The desk adds a PR to the queue there instead of merging. */
  queueRepos?: Set<string>;
  /** Logins whose `Merge desk: queue at <sha>` comment is read (PET-1289). Empty or absent reads none. */
  queueRequesters?: ReadonlySet<string>;
  /** CHG-0027: the hosted model that reviews tier 1 heads through llm-gateway. Absent or null is off. */
  hostedReview?: { provider: 'haiku' | 'sonnet' | 'opus'; dailyMax: number; afterMs: number } | null;
  codex: {
    target: string;
    keyPath: string;
    knownHostsPath: string;
    timeoutMs: number;
  };
}

export type DeskState =
  | { state: 'off' }
  | { state: 'misconfigured'; reason: string }
  | { state: 'ready'; settings: DeskSettings };

export interface DeskEnv {
  DESK_MODE?: string;
  /** `on` sends the desk's DMs to the owner. Anything else logs them instead. */
  DESK_DM?: string;
  DESK_ORG?: string;
  DESK_REPOS?: string;
  DESK_NO_CI_REPOS?: string;
  /** Repos a thread may request a Codex second opinion on, with no desk decision or merge there. */
  DESK_REVIEW_ONLY_REPOS?: string;
  /** `off` stops the desk asking Codex for tier 2 PRs in the review-only repos. Anything else leaves it on. */
  DESK_AUTO_QUEUE?: string;
  DESK_AUTHORS?: string;
  DESK_CLAUDE_REVIEWERS?: string;
  DESK_APP_ID?: string;
  DESK_INSTALLATION_ID?: string;
  DESK_APP_KEY_PATH?: string;
  DESK_POLL_MS?: string;
  DESK_STATE_PATH?: string;
  /** CHG-0024: the Hippocampus URL and token the review ledger writes to. Empty URL turns the ledger off. */
  DESK_LEDGER_URL?: string;
  DESK_LEDGER_TOKEN?: string;
  /** CHG-0024: days of Codex reviews the desk backfills into the ledger at start (default 0 = off, at most 90). A second start writes none of them again. */
  DESK_LEDGER_BACKFILL_DAYS?: string;
  /** CHG-0027: `off` stops the one-time context test (`review-replay/context-job.ts`). */
  DESK_CONTEXT_TEST?: string;
  /** CHG-0040: `off` stops the one-time reviewer exam (`review-replay/exam-job.ts`). */
  DESK_REVIEW_EXAM?: string;
  DESK_CLASSIFIER_REPO?: string;
  DESK_CLASSIFIER_PATH?: string;
  DESK_PYTHON?: string;
  DESK_CODEX_SSH_TARGET?: string;
  DESK_CODEX_SSH_KEY?: string;
  DESK_CODEX_KNOWN_HOSTS?: string;
  DESK_CODEX_TIMEOUT_MS?: string;
  DESK_CODEX_GRADES_PATH?: string;
  DESK_QWEN_URL?: string;
  DESK_QWEN_MODEL?: string;
  DESK_QWEN_SHADOW?: string;
  DESK_QUEUE_REPOS?: string;
  DESK_QUEUE_REQUESTERS?: string;
  DESK_HOSTED_REVIEW?: string;
  DESK_HOSTED_DAILY_MAX?: string;
  DESK_HOSTED_AFTER_MS?: string;
  DESK_FALLBACK_AFTER_MS?: string;
  /** The model gateway (PET-964). Both set sends the Qwen review through it. */
  LLM_GATEWAY_URL?: string;
  LLM_GATEWAY_TOKEN?: string;
}

/** The names codex-review-gate on codex-248 accepts. A wider name never reaches ssh. */
export const REPO_NAME = /^[a-z0-9-]+$/;
const LOGIN = /^[A-Za-z0-9-]+(\[bot\])?$/;
const NUMERIC_ID = /^[1-9][0-9]{0,15}$/;

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function int(value: string | undefined, fallback: number, min: number): number | string {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) return `must be an integer of at least ${min}, not "${value}"`;
  return n;
}

export function loadDeskSettings(
  env: DeskEnv,
  readKey: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): DeskState {
  const mode = (env.DESK_MODE ?? '').trim();
  if (mode === '' || mode === 'off') return { state: 'off' };
  const bad = (reason: string): DeskState => ({ state: 'misconfigured', reason });
  if (mode !== 'dry-run' && mode !== 'on') return bad(`DESK_MODE must be off, dry-run or on, not "${mode}"`);

  const repos = list(env.DESK_REPOS);
  if (repos.length === 0) return bad('DESK_REPOS is empty');
  const badRepo = repos.find((r) => !REPO_NAME.test(r));
  if (badRepo) return bad(`DESK_REPOS holds "${badRepo}", which is not a plain repository name`);
  const noCiRepos = list(env.DESK_NO_CI_REPOS);
  const strayNoCi = noCiRepos.find((r) => !repos.includes(r));
  if (strayNoCi) return bad(`DESK_NO_CI_REPOS holds "${strayNoCi}", which is not on DESK_REPOS`);

  const reviewOnlyRepos = list(env.DESK_REVIEW_ONLY_REPOS);
  const badReviewOnly = reviewOnlyRepos.find((r) => !REPO_NAME.test(r));
  if (badReviewOnly) return bad(`DESK_REVIEW_ONLY_REPOS holds "${badReviewOnly}", which is not a plain repository name`);
  const overlap = reviewOnlyRepos.find((r) => repos.includes(r));
  if (overlap) return bad(`DESK_REVIEW_ONLY_REPOS holds "${overlap}", which is already on DESK_REPOS`);

  const authors = list(env.DESK_AUTHORS);
  if (authors.length === 0) return bad('DESK_AUTHORS is empty, so no PR could ever merge');
  const badAuthor = authors.find((a) => !LOGIN.test(a));
  if (badAuthor) return bad(`DESK_AUTHORS holds "${badAuthor}", which is not a GitHub login`);

  const claudeReviewers = list(env.DESK_CLAUDE_REVIEWERS);
  const badReviewer = claudeReviewers.find((a) => !LOGIN.test(a));
  if (badReviewer) return bad(`DESK_CLAUDE_REVIEWERS holds "${badReviewer}", which is not a GitHub login`);
  const queueRequesters = list(env.DESK_QUEUE_REQUESTERS);
  const badRequester = queueRequesters.find((a) => !LOGIN.test(a));
  if (badRequester) return bad(`DESK_QUEUE_REQUESTERS holds "${badRequester}", which is not a GitHub login`);

  const appId = (env.DESK_APP_ID ?? '').trim();
  const installationId = (env.DESK_INSTALLATION_ID ?? '').trim();
  if (!NUMERIC_ID.test(appId)) return bad('DESK_APP_ID is missing or not numeric');
  if (!NUMERIC_ID.test(installationId)) return bad('DESK_INSTALLATION_ID is missing or not numeric');

  const keyPath = (env.DESK_APP_KEY_PATH ?? '').trim();
  if (!keyPath) return bad('DESK_APP_KEY_PATH is empty');
  let privateKeyPem: string;
  try {
    privateKeyPem = readKey(keyPath);
  } catch (err) {
    return bad(`DESK_APP_KEY_PATH cannot be read: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!/-----BEGIN (RSA )?PRIVATE KEY-----/.test(privateKeyPem)) {
    return bad('DESK_APP_KEY_PATH does not hold a PEM private key');
  }

  const statePath = (env.DESK_STATE_PATH ?? '').trim();
  if (!statePath) return bad('DESK_STATE_PATH is empty, so the desk would forget what it queued on restart');

  const codexTarget = (env.DESK_CODEX_SSH_TARGET ?? '').trim();
  const codexKey = (env.DESK_CODEX_SSH_KEY ?? '').trim();
  const knownHosts = (env.DESK_CODEX_KNOWN_HOSTS ?? '').trim();
  if (!/^[a-z_][a-z0-9_-]*@[A-Za-z0-9.-]+$/.test(codexTarget)) {
    return bad('DESK_CODEX_SSH_TARGET must be user@host');
  }
  if (!codexKey) return bad('DESK_CODEX_SSH_KEY is empty');
  if (!knownHosts) return bad('DESK_CODEX_KNOWN_HOSTS is empty, so ssh could not pin codex-248');

  // Polling faster than once a minute buys nothing: a Codex review takes minutes.
  const pollMs = int(env.DESK_POLL_MS, 180_000, 60_000);
  if (typeof pollMs === 'string') return bad(`DESK_POLL_MS ${pollMs}`);
  // codex-review waits up to an hour for its lock, then reviews.
  const timeoutMs = int(env.DESK_CODEX_TIMEOUT_MS, 90 * 60_000, 60_000);
  if (typeof timeoutMs === 'string') return bad(`DESK_CODEX_TIMEOUT_MS ${timeoutMs}`);

  // The fallback is off until DESK_QWEN_URL names an Ollama server.
  let fallback: DeskSettings['fallback'] = null;
  const qwenUrl = (env.DESK_QWEN_URL ?? '').trim().replace(/\/$/, '');
  if (qwenUrl) {
    if (!/^https?:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(qwenUrl)) return bad('DESK_QWEN_URL must be http(s)://host[:port]');
    const afterMs = int(env.DESK_FALLBACK_AFTER_MS, 2 * 3_600_000, 600_000);
    if (typeof afterMs === 'string') return bad(`DESK_FALLBACK_AFTER_MS ${afterMs}`);
    // numCtx matches Pulse's 8192, so both share the one qwen3:8b runner on the 3060 Ti. A larger
    // context makes Ollama reload the model and add KV cache that 8 GB of VRAM may not hold.
    // 12,000 characters of diff is about 4,000 tokens, which leaves room for the prompt and the answer.
    fallback = {
      afterMs,
      qwen: { url: qwenUrl, model: (env.DESK_QWEN_MODEL ?? '').trim() || 'qwen3:8b', numCtx: 8192, maxDiffChars: 12_000, timeoutMs: 5 * 60_000 },
    };
  }

  const shadow = (env.DESK_QWEN_SHADOW ?? '').trim();
  if (shadow !== '' && shadow !== 'on' && shadow !== 'off') return bad('DESK_QWEN_SHADOW must be on, off or empty');
  if (shadow === 'on' && !fallback) return bad('DESK_QWEN_SHADOW=on needs DESK_QWEN_URL');

  const hosted = (env.DESK_HOSTED_REVIEW ?? '').trim();
  if (!['', 'off', 'haiku', 'sonnet', 'opus'].includes(hosted)) return bad('DESK_HOSTED_REVIEW must be off, haiku, sonnet, opus or empty');
  const hostedOn = hosted !== '' && hosted !== 'off';
  // Read only when the review is on: a typo in an unused setting must not stop the desk.
  const dailyMax = hostedOn ? int(env.DESK_HOSTED_DAILY_MAX, 20, 1) : 20;
  if (typeof dailyMax === 'string') return bad(`DESK_HOSTED_DAILY_MAX ${dailyMax}`);
  // A thread's own reviewer gets this long first.
  const hostedAfterMs = hostedOn ? int(env.DESK_HOSTED_AFTER_MS, 20 * 60_000, 0) : 0;
  if (typeof hostedAfterMs === 'string') return bad(`DESK_HOSTED_AFTER_MS ${hostedAfterMs}`);

  return {
    state: 'ready',
    settings: {
      mode,
      org: (env.DESK_ORG ?? '').trim() || 'PeteDio-Labs',
      repos,
      authors: new Set(authors.map((a) => a.toLowerCase())),
      claudeReviewers: new Set(claudeReviewers.map((a) => a.toLowerCase())),
      noCiRepos: new Set(noCiRepos),
      reviewOnlyRepos,
      appId,
      installationId,
      privateKeyPem,
      pollMs,
      statePath,
      codexGradesPath: (env.DESK_CODEX_GRADES_PATH ?? '').trim(),
      classifierRepo: (env.DESK_CLASSIFIER_REPO ?? '').trim() || 'petedio-iac',
      classifierPath: (env.DESK_CLASSIFIER_PATH ?? '').trim() || 'scripts/pr-blast-radius.py',
      python: (env.DESK_PYTHON ?? '').trim() || 'python3',
      fallback,
      qwenShadow: shadow === 'on',
      queueRepos: new Set(list(env.DESK_QUEUE_REPOS)),
      queueRequesters: new Set(queueRequesters.map((a) => a.toLowerCase())),
      hostedReview: hostedOn ? { provider: hosted as 'haiku' | 'sonnet' | 'opus', dailyMax, afterMs: hostedAfterMs } : null,
      codex: { target: codexTarget, keyPath: codexKey, knownHostsPath: knownHosts, timeoutMs },
    },
  };
}

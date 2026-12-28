/**
 * Starts the merge desk when DESK_MODE asks for it (PET-645), and holds the one instance
 * the Discord button handler and /health read.
 */
import { splittingReviewer, SPLIT } from './qwen-split.js';
import { gatewayFromEnv } from '../clients/llmGateway.js';
import { gatewayReviewer, ollamaReviewer, type QwenReviewer, type QwenSettings } from './qwen.js';
import type { Client } from 'discord.js';
import { loadDeskSettings, type DeskState, type DeskEnv } from './config.js';
import { CodexQueue, codexReviews } from './codex.js';
import { codexUsageReporter } from './codex-usage.js';
import { CodexQuotaWatch, type CodexQuotaState } from './codex-quota.js';
import { CodexReviewRequests, RESUME_AFTER_MS } from './review-requests.js';
import { hippocampusLedger, offLedger } from './review-ledger.js';
import { backfillReviews } from './review-backfill.js';
import { runContextJob } from '../review-replay/context-job.js';
import { runExamJob } from '../review-replay/exam-job.js';
import { MergeDesk, type DeskStatus } from './desk.js';
import { discordNotifier } from './discord.js';
import { GitHubApp } from './github.js';
import { DeskStore } from './store.js';
import { CodexGradeStore } from './codex-grades.js';
import { hostedReviewer, type HostedProvider, type HostedReviewer } from './hosted.js';
import { logger } from '../utils/index.js';
import type { Notifier } from './desk.js';

/**
 * Discord is for alerts only, so the desk sends no DM unless DESK_DM=on. Each message it would
 * have sent goes to the log, which says it was withheld. The desk's decisions are on the PR
 * (its comments and the merge itself) and in /health.
 */
function logNotifier(): Notifier {
  return {
    async dm(content) {
      logger.info(`[Desk] DM withheld (DESK_DM is not on): ${content.slice(0, 300).replace(/\n/g, ' ')}`);
    },
  };
}

let desk: MergeDesk | null = null;
let reviewRequests: CodexReviewRequests | null = null;
let deskGithub: GitHubApp | null = null;
let deskState: DeskState = { state: 'off' };
/** What the Codex runs say about the allowance. Read by /health, so get_overview can say Codex is out. */
const codexQuota = new CodexQuotaWatch();

export function startDesk(client: Client, ownerUserId: string, env: DeskEnv = process.env as DeskEnv): void {
  deskState = loadDeskSettings(env);
  if (deskState.state === 'off') {
    logger.info('[Desk] The merge desk is off (DESK_MODE is empty)');
    return;
  }
  if (deskState.state === 'misconfigured') {
    logger.error(`[Desk] The merge desk is off because it is misconfigured: ${deskState.reason}`);
    return;
  }
  const s = deskState.settings;
  let store: DeskStore;
  try {
    store = new DeskStore(s.statePath);
  } catch (err) {
    // Without its memory the desk would queue and DM twice, so it stays off and says why.
    deskState = { state: 'misconfigured', reason: `DESK_STATE_PATH ${s.statePath} cannot be opened: ${String(err)}` };
    logger.error(`[Desk] The merge desk is off because it is misconfigured: ${deskState.reason}`);
    return;
  }
  let grades: CodexGradeStore | undefined;
  if (s.codexGradesPath) {
    try {
      grades = new CodexGradeStore(s.codexGradesPath);
    } catch (err) {
      // Grading is a measurement. A bad path costs the measurement, not the desk.
      logger.error(`[Desk] Codex grading is off: DESK_CODEX_GRADES_PATH ${s.codexGradesPath} cannot be opened: ${String(err)}`);
    }
  }
  // One queue and one GitHub client for both, so a requested second opinion and the desk's own
  // reviews share the gate's one-at-a-time lock.
  // PET-1214: each Codex run is also a Thalamus record, when LLM_GATEWAY_URL and LLM_GATEWAY_TOKEN are set.
  const report = codexUsageReporter(gatewayFromEnv(env.LLM_GATEWAY_URL, env.LLM_GATEWAY_TOKEN), logger);
  const codex = new CodexQueue({
    ...s.codex,
    hold: () => codexQuota.heldUntil(),
    covered: async (repo, pr) => {
      const head = (await github.getPull(repo, pr)).headSha;
      const memory = store.get(repo, pr);
      // "Review again" asks for a second read of one head, so only reviews posted after the tap count.
      const since = memory.requeueSha === head ? Date.parse(memory.requeuedAt ?? '') || 0 : 0;
      return codexReviews(await github.listReviews(repo, pr)).some((r) => r.commitId === head && Date.parse(r.submittedAt) > since);
    },
    onRun: (run) => {
      codexQuota.note(run);
      report?.(run);
    },
  });
  const github = new GitHubApp({ appId: s.appId, installationId: s.installationId, privateKeyPem: s.privateKeyPem, org: s.org });
  deskGithub = github;
  // A queued second opinion makes Codex required for that PR (decide.ts), so the mark is saved before the queue call.
  // CHG-0024: DESK_LEDGER_URL turns the review ledger on. A URL with no token is a start-up error, not a silent skip.
  const ledgerUrl = (env.DESK_LEDGER_URL ?? '').trim();
  let ledger = offLedger;
  if (ledgerUrl) {
    try {
      ledger = hippocampusLedger({ baseUrl: ledgerUrl, token: (env.DESK_LEDGER_TOKEN ?? '').trim(), log: logger });
    } catch (err) {
      // A bad ledger setting must not stop the merge desk or the reports that start after it. It stays off, and says why.
      logger.error(`[Desk] Review ledger is OFF: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  logger.info(`[Desk] Review ledger ${ledger === offLedger ? 'off' : `on (${ledgerUrl})`}`);
  reviewRequests = new CodexReviewRequests({
    ledger,
    saved: store,
    queue: codex,
    held: () => codexQuota.heldUntil(),
    github,
    // A requested review may name a review-only repo, which the desk never polls, so only a desk repo gets the mark.
    repos: [...s.repos, ...s.reviewOnlyRepos],
    log: logger,
    onQueued: (repo, pr) => {
      if (s.repos.includes(repo)) store.update(repo, pr, { secondOpinionAt: new Date().toISOString() });
    },
  });
  desk = new MergeDesk({
    settings: s,
    github,
    codex,
    releaseCodexHold: () => codexQuota.release(),
    codexReleasedAt: () => codexQuota.releasedAt(),
    qwen: s.fallback ? qwenReviewer(s.fallback.qwen, env) : undefined,
    hosted: s.hostedReview ? hostedFromEnv(s.hostedReview.provider, env) : undefined,
    shadowReviewer: s.qwenShadow && s.fallback ? shadowQwenReviewer(s.fallback.qwen, env) : undefined,
    store,
    grades,
    ledger,
    // CHG-0024: tier 2 PRs in review-only repos get Codex without a thread asking. DESK_AUTO_QUEUE=off turns it off.
    reviewOnly: s.reviewOnlyRepos.length > 0 && (env.DESK_AUTO_QUEUE ?? '').trim() !== 'off' ? { repos: s.reviewOnlyRepos, request: (repo, pr, effort) => reviewRequests!.request(repo, pr, effort), budget: () => (codexQuota.heldUntil() ? 0 : codexQuota.autoQueueBudget()) } : undefined,
    notifier: (env.DESK_DM ?? '').trim() === 'on' ? discordNotifier(client, ownerUserId) : logNotifier(),
    log: logger,
  });
  desk.start();
  // PET-1143: a restart used to forget every unfinished request. A failed resume runs again, three times in all.
  const resume = (left: number): void => {
    setTimeout(() => {
      void reviewRequests!
        .resume()
        .then((r) => {
          logger.info(`[Desk] Codex requests resumed: read ${r.read}, queued ${r.queued}, settled ${r.settled}, dropped ${r.dropped}, failed ${r.failed}`);
          if (r.failed > 0 && left > 1) resume(left - 1);
        })
        .catch((err) => logger.error(`[Desk] Codex request resume failed: ${String(err).slice(0, 200)}`));
    }, RESUME_AFTER_MS).unref();
  };
  resume(3);
  // CHG-0024: backfill the ledger from old Codex reviews, only when DESK_LEDGER_BACKFILL_DAYS asks (at most 90).
  // ⚠ It reads the reviews of every recent PR, about 600 GitHub calls. On by default, each deploy ran it, and
  // 2026-12-23's deploys spent the App's hourly limit, so the merge desk could not poll.
  const backfillRaw = (env.DESK_LEDGER_BACKFILL_DAYS ?? '').trim();
  const backfillDays = backfillRaw === '' ? 0 : Number(backfillRaw);
  if (Number.isNaN(backfillDays)) logger.warn(`[Desk] DESK_LEDGER_BACKFILL_DAYS=${backfillRaw.slice(0, 20)} is not a number, so nothing is backfilled`);
  if (backfillDays > 0 && ledger !== offLedger) {
    void backfillReviews({ github, ledger, store, repos: [...s.repos, ...s.reviewOnlyRepos], days: Math.min(backfillDays, 90), log: logger }).catch((err) => {
      logger.error(`[Desk] Review backfill failed: ${String(err).slice(0, 200)}`);
    });
  }
  // CHG-0027: the one-time context test. It calls the model at the back of the gateway queue. DESK_CONTEXT_TEST=off stops it.
  const contextGateway = gatewayFromEnv(env.LLM_GATEWAY_URL, env.LLM_GATEWAY_TOKEN);
  if (contextGateway && s.statePath !== ':memory:' && (env.DESK_CONTEXT_TEST ?? '').trim() !== 'off') {
    setTimeout(() => {
      const job = () => runContextJob({ gateway: contextGateway, path: `${s.statePath}.context-test.json`, log: logger });
      // A run that failed once gets its second try in a second pass.
      void job()
        .then((r) => (r.done < r.wanted ? job() : r))
        .catch((err) => logger.warn(`context test: ${String(err).slice(0, 200)}`));
    }, 60_000).unref?.();
  }
  // CHG-0040: the one-time reviewer exam, Qwen and Haiku on bugs that got past review. DESK_REVIEW_EXAM=off stops it.
  if (contextGateway && s.statePath !== ':memory:' && (env.DESK_REVIEW_EXAM ?? '').trim() !== 'off') {
    setTimeout(() => {
      const job = () => runExamJob({ gateway: contextGateway, path: `${s.statePath}.review-exam.json`, log: logger });
      void job()
        .then((r) => (r.done < r.wanted ? job() : r))
        .catch((err) => logger.warn(`review exam: ${String(err).slice(0, 200)}`));
    }, 120_000).unref?.();
  }
  logger.info(`[Desk] The merge desk is ${s.mode} for ${s.repos.join(', ')}`);
}

/** Second-opinion Codex reviews a thread asked for. Null while the desk is off or misconfigured. */
export function getReviewRequests(): CodexReviewRequests | null {
  return reviewRequests;
}

/** The desk's GitHub client, for a read another route makes (GET /v1/tracker). Null while the desk is off. */
export function getDeskGithub(): GitHubApp | null {
  return deskGithub;
}

export function getDesk(): MergeDesk | null {
  return desk;
}

/** For /health: the state, and once running, what the last poll read. */
export function deskHealth(): { state: string; reason?: string; codex?: CodexQuotaState } & Partial<DeskStatus> {
  if (deskState.state === 'misconfigured') return { state: 'misconfigured', reason: deskState.reason };
  if (!desk) return { state: deskState.state === 'ready' ? 'starting' : 'off' };
  return { state: 'running', ...desk.status(), codex: codexQuota.snapshot() };
}

/** The hosted tier 1 review goes through llm-gateway only: it holds the key, the cap and the record. */
export function hostedFromEnv(provider: HostedProvider, env: { LLM_GATEWAY_URL?: string; LLM_GATEWAY_TOKEN?: string; LLM_GATEWAY_JOBS?: string }): HostedReviewer | undefined {
  const gateway = gatewayFromEnv(env.LLM_GATEWAY_URL, env.LLM_GATEWAY_TOKEN, env.LLM_GATEWAY_JOBS);
  if (!gateway) {
    logger.error('[Desk] DESK_HOSTED_REVIEW is set but the llm gateway is not, so the hosted review is off');
    return undefined;
  }
  return hostedReviewer(gateway, provider);
}

/** The record-only pass (CHG-0027): through llm-gateway only, so every call is on its record. */
export function shadowQwenReviewer(q: QwenSettings, env: { LLM_GATEWAY_URL?: string; LLM_GATEWAY_TOKEN?: string; LLM_GATEWAY_JOBS?: string }): QwenReviewer | undefined {
  const gateway = gatewayFromEnv(env.LLM_GATEWAY_URL, env.LLM_GATEWAY_TOKEN, env.LLM_GATEWAY_JOBS);
  if (!gateway) {
    logger.error('[Desk] DESK_QWEN_SHADOW is on but the llm gateway is not set, so the record-only pass is off');
    return undefined;
  }
  const reviewer = gatewayReviewer(gateway, { ...q, priority: 9 }, {
    review: async () => {
      throw new Error('the llm gateway is unreachable, and the record-only pass does not ask Ollama direct');
    },
  });
  // Half the heads are too long for one prompt, so this pass reads them in parts. The fallback pass does not.
  return splittingReviewer(reviewer, { ...SPLIT, maxDiffChars: q.maxDiffChars }, (line) => logger.info(`merge desk: record-only Qwen ${line}`));
}

/** Through llm-gateway when LLM_GATEWAY_URL and LLM_GATEWAY_TOKEN are both set, and Ollama direct otherwise. */
export function qwenReviewer(q: QwenSettings, env: { LLM_GATEWAY_URL?: string; LLM_GATEWAY_TOKEN?: string; LLM_GATEWAY_JOBS?: string }): QwenReviewer {
  const direct = ollamaReviewer(q);
  const gateway = gatewayFromEnv(env.LLM_GATEWAY_URL, env.LLM_GATEWAY_TOKEN, env.LLM_GATEWAY_JOBS);
  return gateway ? gatewayReviewer(gateway, q, direct) : direct;
}

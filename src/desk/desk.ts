/**
 * The merge desk (PET-645): queue Codex, merge tiers 0 and 1, and comment on the rest.
 *
 * WHY IT POLLS. Reflex runs on the LAN with no inbound route, and a webhook would need
 * one. A Codex review takes minutes, so a poll every three minutes costs nothing a
 * webhook would save. Each poll reads every open PR in DESK_REPOS and decides each one
 * from facts (src/desk/decide.ts).
 *
 * WHAT IT SAYS. A failed merge, a failed Codex queue and the two-round stop each post one
 * comment on the PR and one DM, because each needs Pedro to act. A merge, and a PR the desk will not merge, post the PR
 * comment only: a DM that needs no action is noise (PET-704). Each is saved before it is
 * sent and retried until it lands. A PR that is waiting on CI, Codex or a thread is
 * logged and nothing else: those states are visible on the PR already.
 *
 * ⚠ A FAILURE IS NEVER SILENT, AND NEVER A MERGE. Any error reading a PR stops that PR's
 * evaluation for this poll. The desk merges only when every fact was read on this poll.
 *
 * ⚠ THE MERGE IS PINNED TO THE REVIEWED HEAD. GitHub refuses a merge whose `sha` is not
 * the head, so a push after the review can never ride along with it.
 */
import type { CodexQueue, QueueResult } from './codex.js';
import { codexReviews } from './codex.js';
import { claudeOnHead, claudeReviews } from './claude-review.js';
import type { ClassifierSource, RunPython } from './classify.js';
import { classify } from './classify.js';
import type { QwenReviewer } from './qwen.js';
import type { CodexGradeStore, GradeSummary } from './codex-grades.js';
import { checkGate, decide, blockingRounds, MAX_ROUNDS, QUEUE_MAX_TRIES, type Decision, type Facts, QWEN_MAX_TRIES, type QwenVerdict, WAITING_FOR_CLAUDE, queueBlock, approvedByPerson, HUMAN_APPROVAL_REPOS, HUMAN_APPROVERS } from './decide.js';
import type { DeskSettings } from './config.js';
import type { GitHubApp } from './github.js';
import type { DeskStore, Outgoing } from './store.js';
import { reviewTypeLabel, reviewTypeOf } from './review-type.js';
import { queueRequestOf, requestRefusal, type RequestVerdict } from './queue-request.js';
import type { ReviewLedger } from './review-ledger.js';
import { HOSTED_MAX_DIFF_CHARS, hostedComment, type HostedReviewer } from './hosted.js';

export interface Button {
  customId: string;
  label: string;
  style: 'primary' | 'secondary' | 'danger';
}

export interface Notifier {
  /** One DM to the owner. */
  dm(content: string, buttons?: Button[]): Promise<void>;
}

export interface DeskLog {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

/** How long the desk waits before it asks Codex again about one head. */
const AUTO_ASK_BACKOFF_MS = 3 * 60 * 60 * 1000;

export interface DeskDeps {
  settings: DeskSettings;
  github: GitHubApp;
  /** Review again asks Codex even before the reset time, in case a free reset was spent. */
  releaseCodexHold?: () => void;
  /** When the Codex quota hold was last lifted (epoch ms). */
  codexReleasedAt?: () => number;
  codex: CodexQueue;
  /** The Codex-out fallback reviewer (PET-751). Absent keeps the Codex-only gate. */
  qwen?: QwenReviewer;
  /** The record-only pass's own reviewer: lower priority, gateway only, and no shared breaker with the fallback. */
  shadowReviewer?: QwenReviewer;
  store: DeskStore;
  /** Codex's grades of Qwen's verdicts (PET-899). Absent turns grading off. Never read into a Qwen prompt. */
  grades?: CodexGradeStore;
  notifier: Notifier;
  /** The hosted tier 1 review (CHG-0027). Absent turns it off. */
  hosted?: HostedReviewer;
  /** The review ledger (CHG-0024). The record-only Qwen pass writes to it. */
  ledger?: ReviewLedger;
  log: DeskLog;
  runPython?: RunPython;
  /**
   * CHG-0024: repos the desk never merges (DESK_REVIEW_ONLY_REPOS). Each poll reads their open PRs and, for a tier 2 PR with
   * no Codex review of its head, calls `request`, which is CodexReviewRequests.request. Absent leaves those repos request-only.
   */
  reviewOnly?: {
    repos: string[];
    request: (repo: string, pr: number, effort: 'high') => Promise<{ kind: string }>;
    /** Reviews the desk may ask for in one poll: 3 by default, 0 while Codex is out of quota, 1 to probe it. */
    budget?: () => number;
  };
}

export interface DeskStatus {
  mode: DeskSettings['mode'];
  repos: string[];
  lastPollAt: string | null;
  lastPollError: string | null;
  /** PRs read on the last poll, so "nothing to merge" and "read nothing" differ. */
  lastPollPrs: number;
  /** Repos the last poll listed without error, out of reposConfigured. A repo the desk could not read is not "no PRs". */
  reposRead: number;
  reposConfigured: number;
  merged: number;
}

export interface QwenLedger {
  judged: number;
  clean: number;
  block: number;
  unreadable: number;
  tooLarge: number;
  mergedByQwen: number;
  mergedByCiOnly: number;
  reverted: number;
  since: string | null;
  recent: { repo: string; pr: number; by: string; verdict: string; merged: boolean; outcome: string | null; at: string }[];
}

/** A fallback merge with no revert after this long is marked `held`, and the poll stops reading commits for it. */
const HOLD_AFTER_MS = 14 * 24 * 3_600_000;

export const BUTTON_PREFIX = 'desk';

export function buttonId(action: 'merge' | 'again', repo: string, n: number, sha: string): string {
  return `${BUTTON_PREFIX}:${action}:${repo}:${n}:${sha}`;
}

export function parseButtonId(id: string): { action: 'merge' | 'again'; repo: string; n: number; sha: string } | null {
  const m = /^desk:(merge|again):([a-z0-9-]+):([1-9][0-9]{0,5}):([0-9a-f]{40})$/.exec(id);
  if (!m) return null;
  return { action: m[1] as 'merge' | 'again', repo: m[2]!, n: Number(m[3]), sha: m[4]! };
}

const short = (sha: string) => sha.slice(0, 7);
const QUOTA_DM_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Paths the classifier on the default branch must grade tier 2 before the desk trusts any
 * lower tier. The desk runs whatever rules are on main, so until the rules that guard the
 * desk itself are there, every PR waits for Pedro. Each canary is a path, not a copy of a
 * rule: the rules keep one home in petedio-iac.
 */
export const TIER2_CANARIES = [
  'scripts/pr-blast-radius.py',
  'scripts/seed-desk-canary.sh',
  'scripts/reseed-desk-canary.sh',
  'scripts/vault-seed.sh',
  'CLAUDE.md',
  '.claude/CLAUDE.md',
  '.claude/settings.json',
  '.claude/hooks/desk-canary.sh',
  '.claude/rules/desk-canary.md',
  'Claude/working-agreement.md',
];

export class MergeDesk {
  private readonly busy = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private readonly state: DeskStatus;
  private readonly cache = new Map<string, Promise<unknown>>();
  /** The delivery running for each PR, so the next one waits for it. */
  private readonly delivering = new Map<string, Promise<void>>();
  /** Queue calls in flight, so tests and shutdown can wait for them. */
  readonly inflight = new Set<Promise<unknown>>();
  /** When the last quota-refusal DM went out. A quota refusal hits every PR at once (PET-704). */
  private lastQuotaDmAt = 0;

  constructor(private readonly deps: DeskDeps) {
    this.state = {
      mode: deps.settings.mode,
      repos: deps.settings.repos,
      lastPollAt: null,
      lastPollError: null,
      lastPollPrs: 0,
      reposRead: 0,
      reposConfigured: 0,
      merged: 0,
    };
  }

  status(): DeskStatus {
    return { ...this.state };
  }

  start(): void {
    const tick = () => {
      this.poll().catch((err) => this.deps.log.error(`merge desk: poll failed: ${String(err)}`));
    };
    void this.recoverOrphans()
      .catch((err) => this.deps.log.error(`merge desk: recovering interrupted queues: ${String(err)}`))
      .finally(tick);
    this.timer = setInterval(tick, this.deps.settings.pollMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Values read once per poll: default branches, the classifier, each repo's workflows. */
  private cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    let hit = this.cache.get(key) as Promise<T> | undefined;
    if (!hit) {
      hit = load();
      this.cache.set(key, hit);
      hit.catch(() => this.cache.delete(key));
    }
    return hit;
  }

  private defaultBranch(repo: string): Promise<string> {
    return this.cached(`branch:${repo}`, () => this.deps.github.defaultBranch(repo));
  }

  private classifierSource(): ClassifierSource {
    const { github, settings } = this.deps;
    return {
      classifier: () =>
        this.cached('classifier', async () => {
          const branch = await this.defaultBranch(settings.classifierRepo);
          const text = await github.fileText(settings.classifierRepo, settings.classifierPath, branch);
          if (!text) throw new Error(`${settings.classifierRepo}:${settings.classifierPath} is missing on ${branch}`);
          return text;
        }),
      workflows: (repo) =>
        this.cached(`workflows:${repo}`, async () => {
          const branch = await this.defaultBranch(repo);
          const out: Record<string, string> = {};
          for (const name of await github.listDir(repo, '.github/workflows', branch)) {
            if (!/\.ya?ml$/.test(name)) continue;
            const text = await github.fileText(repo, `.github/workflows/${name}`, branch);
            if (text !== null) out[name] = text;
          }
          return out;
        }),
    };
  }

  /** Null when the rules on main grade every canary tier 2; otherwise the first gap. */
  private rulesGap(): Promise<string | null> {
    const { settings } = this.deps;
    return this.cached('canaries', async () => {
      for (const path of TIER2_CANARIES) {
        const c = await classify(settings.classifierRepo, [{ path }], this.classifierSource(), settings.python, this.deps.runPython);
        if (c.tier !== 2) return `the rules on ${settings.classifierRepo} main grade ${path} tier ${c.tier}, not 2, so the desk treats every PR as tier 2`;
      }
      return null;
    });
  }

  /**
   * A queue call that was running when the last process stopped never reports. Mark each
   * one failed and say so once, with a button to queue it again.
   */
  async recoverOrphans(): Promise<void> {
    const { store, log } = this.deps;
    for (const { repo, n, memory } of store.entries()) {
      if (!memory.queueRunning || !memory.queuedSha) continue;
      // A restart is not a Codex failure. Queue again on the next poll, a few times per head;
      // only a head that keeps getting interrupted is reported (PET-751).
      if ((memory.queueTries ?? 1) < QUEUE_MAX_TRIES) {
        // queuedAt restarts so a long Codex run cut off by the restart does not look like Codex being out.
        store.update(repo, n, { queueRunning: false, queuedAt: new Date().toISOString(), queueFailedSha: memory.queuedSha, queueFailedAt: new Date(0).toISOString() });
        log.warn(`merge desk: the Codex queue for ${repo}#${n} at ${short(memory.queuedSha)} was running when pete-bot stopped; queueing again`);
        continue;
      }
      store.update(repo, n, { queueRunning: false });
      log.warn(`merge desk: the Codex queue for ${repo}#${n} at ${short(memory.queuedSha)} was running when pete-bot stopped`);
      await this.reportQueueFailure(repo, n, memory.queuedSha, 'Reflex restarted while it ran', '').catch((err) =>
        log.error(`merge desk: reporting the interrupted queue for ${repo}#${n}: ${String(err)}`),
      );
    }
  }

  /** Saves a report, then tries to send it. A part that fails stays saved for the next poll. */
  private async report(repo: string, n: number, out: Omit<Outgoing, 'id'>): Promise<void> {
    const { store, log } = this.deps;
    const item: Outgoing = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, ...out };
    store.update(repo, n, { outbox: [...(store.get(repo, n).outbox ?? []), item] });
    await this.deliver(repo, n).catch((err) => log.warn(`merge desk: a report on ${repo}#${n} failed; the next poll retries it: ${String(err)}`));
  }

  /**
   * Sends what the desk still owes one PR. Calls for one PR run one after another, so a
   * queue result and a poll can't both send the same saved report before either clears it.
   */
  private deliver(repo: string, n: number): Promise<void> {
    const key = `${repo}#${n}`;
    const next = (this.delivering.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => this.drain(repo, n));
    this.delivering.set(key, next);
    next
      .finally(() => {
        if (this.delivering.get(key) === next) this.delivering.delete(key);
      })
      .catch(() => undefined);
    return next;
  }

  /** Sends the saved reports, oldest first. Each part is cleared once it lands. */
  private async drain(repo: string, n: number): Promise<void> {
    const { store, github, notifier } = this.deps;
    const clear = (id: string, part: Partial<Outgoing> | null) => {
      const outbox = (store.get(repo, n).outbox ?? []).flatMap((o) =>
        o.id !== id ? [o] : part === null ? [] : [{ ...o, ...part }],
      );
      store.update(repo, n, { outbox: outbox.length ? outbox : undefined });
    };
    for (const item of store.get(repo, n).outbox ?? []) {
      if (item.comment) {
        await github.comment(repo, n, item.comment);
        clear(item.id, { comment: undefined });
      }
      if (item.dm) await notifier.dm(item.dm, item.buttons);
      clear(item.id, null);
    }
  }

  private async deliverPending(errors: string[]): Promise<void> {
    for (const { repo, n, memory } of this.deps.store.entries()) {
      if (!memory.outbox?.length) continue;
      await this.deliver(repo, n).catch((err) => errors.push(`${repo}#${n}: delivering a report: ${String(err)}`));
    }
  }

  /** `repo#n@sha` to when the desk last looked at it for Codex, so a Codex that is out, or a failing read, is retried every few hours, not every poll. */
  private readonly autoAsked = new Map<string, number>();
  /** Set per poll: review-only repos the desk could not read (no App on the repo, say). Never the poll error: those repos are not the merge gate. */
  reviewOnlyUnread: string[] = [];

  /**
   * Tier 2 PRs in review-only repos get a Codex review without a thread asking (CHG-0024). It reads each repo with the same
   * App and the same classifier as the merge gate, and it only asks: the review is the thread's to act on, and nothing merges here.
   */
  private async autoQueueReviewOnly(): Promise<void> {
    const ro = this.deps.reviewOnly;
    if (!ro) return;
    const budget = ro.budget ? ro.budget() : 3;
    if (budget <= 0) {
      this.deps.log.info('merge desk: Codex is out of quota, so the review-only auto-queue is paused');
      return;
    }
    const unread: string[] = [];
    let asked = 0;
    const now = Date.now();
    for (const repo of ro.repos) {
      let pulls;
      try {
        pulls = await this.deps.github.listOpenPulls(repo);
      } catch (err) {
        unread.push(repo);
        this.deps.log.warn(`merge desk: cannot read open PRs of review-only repo ${repo}: ${String(err).slice(0, 200)}`);
        continue;
      }
      for (const pull of pulls) {
        try {
          const detail = await this.deps.github.getPull(repo, pull.number);
          const head = detail.headSha;
          // Only a PR from an allowed author on the repo's own branch, never a draft or a fork: a stranger's
          // diff must not spend Codex quota or reach Codex as input (the same authors the merge gate trusts).
          if (detail.draft || !this.deps.settings.authors.has(detail.author) || detail.headRepo !== `${this.deps.settings.org}/${repo}`) continue;
          const key = `${repo}#${pull.number}@${head}`;
          const last = this.autoAsked.get(key);
          if (last !== undefined && now - last < AUTO_ASK_BACKOFF_MS) continue;
          if (asked >= budget) continue;
          // Marked before the request, so a throw below still backs off instead of retrying every poll.
          this.autoAsked.set(key, now);
          const files = await this.deps.github.listFiles(repo, pull.number);
          let tier = (await classify(repo, files, this.classifierSource(), this.deps.settings.python, this.deps.runPython)).tier;
          if (tier < 2 && (await this.rulesGap())) tier = 2;
          if (tier < 2) continue;
          const out = await ro.request(repo, pull.number, 'high');
          if (out.kind === 'queued') {
            asked++;
            this.deps.log.info(`merge desk: queued Codex (high) for tier 2 ${repo}#${pull.number} at ${short(head)}`);
          }
        } catch (err) {
          this.deps.log.warn(`merge desk: auto-queue for ${repo}#${pull.number}: ${String(err).slice(0, 200)}`);
        }
      }
    }
    this.reviewOnlyUnread = unread;
    if (this.autoAsked.size > 500) for (const k of [...this.autoAsked.keys()].slice(0, this.autoAsked.size - 500)) this.autoAsked.delete(k);
  }

  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    this.cache.clear();
    let prs = 0;
    let reposRead = 0;
    const errors: string[] = [];
    try {
      await this.deliverPending(errors);
      await this.followQueue(errors);
      for (const repo of this.deps.settings.repos) {
        let pulls;
        try {
          pulls = await this.deps.github.listOpenPulls(repo);
        } catch (err) {
          errors.push(`${repo}: ${String(err)}`);
          continue;
        }
        reposRead++;
        for (const pull of pulls) {
          prs++;
          try {
            await this.evaluate(repo, pull.number);
          } catch (err) {
            errors.push(`${repo}#${pull.number}: ${String(err)}`);
          }
        }
      }
      // Skipped, not awaited, when off: an extra tick here would change when the desk's own queue jobs finish relative to poll().
      if (this.deps.reviewOnly) await this.autoQueueReviewOnly().catch((err) => this.deps.log.warn(`merge desk: review-only auto-queue failed: ${String(err).slice(0, 200)}`));
      const o = this.deps.store.ledgerOpen().length === 0 ? null : await this.checkLedgerOutcomes().catch((err) => {
        errors.push(`ledger outcomes: ${String(err)}`);
        return null;
      });
      if (o) this.deps.log.info(`merge desk: checked ${o.checked} fallback merges against ${o.read} commit subjects; ${o.reverted} reverted`);
    } finally {
      this.polling = false;
      this.state.lastPollAt = new Date().toISOString();
      this.state.lastPollPrs = prs;
      this.state.reposRead = reposRead;
      this.state.reposConfigured = this.deps.settings.repos.length;
      this.state.lastPollError = errors.length ? errors.slice(0, 3).join('; ').slice(0, 500) : null;
      for (const e of errors) this.deps.log.warn(`merge desk: ${e}`);
      this.deps.log.info(`merge desk: read ${prs} open PRs in ${reposRead} of ${this.deps.settings.repos.length} repos, ${errors.length} errors`);
    }
  }

  private async facts(repo: string, n: number): Promise<Facts> {
    const { github, settings, store } = this.deps;
    const pull = await github.getPull(repo, n);
    // Memory saved before PET-751 has no queuedAt. Start the fallback clock when the desk first sees that.
    const seen = store.get(repo, n);
    if (seen.queuedSha && !seen.queuedAt) store.update(repo, n, { queuedAt: new Date().toISOString() });
    const claudeMode = settings.claudeReviewers.size > 0;
    const requesters = settings.queueRepos?.has(repo) ? (settings.queueRequesters ?? new Set<string>()) : new Set<string>();
    const [defaultBranch, files, reviews, comments, checks, unresolvedThreads] = await Promise.all([
      this.defaultBranch(repo),
      github.listFiles(repo, n),
      github.listReviews(repo, n),
      // Read only when Claude reviews are on, so the Codex-only gate makes the same calls as before.
      claudeMode || requesters.size ? github.listComments(repo, n) : Promise.resolve([]),
      github.checks(repo, pull.headSha),
      github.unresolvedThreads(repo, n),
    ]);
    const requiredChecks = await github.requiredChecks(repo, defaultBranch);
    let classification = await classify(repo, files, this.classifierSource(), settings.python, this.deps.runPython);
    if (classification.tier < 2) {
      const gap = await this.rulesGap();
      if (gap) classification = { ...classification, tier: 2, reasons: [gap, ...classification.reasons] };
    }
    const queueRequest = queueRequestOf(comments, requesters);
    const branchChecks = queueRequest ? await github.branchChecks(repo, defaultBranch) : undefined;
    return {
      repoFullName: `${settings.org}/${repo}`,
      defaultBranch,
      authors: settings.authors,
      noCi: settings.noCiRepos.has(repo),
      pull,
      classification,
      codex: codexReviews(reviews),
      claude: claudeMode ? claudeReviews(reviews, comments, settings.claudeReviewers) : [],
      queueRequest,
      branchChecks,
      claudeMode,
      checks,
      requiredChecks,
      unresolvedThreads,
      personApproved: HUMAN_APPROVAL_REPOS.has(repo) ? approvedByPerson(reviews, pull.headSha) : undefined,
      memory: store.get(repo, n),
      codexReleasedAt: this.deps.codexReleasedAt?.(),
      fallback: settings.fallback && this.deps.qwen ? { enabled: true, afterMs: settings.fallback.afterMs } : { enabled: false, afterMs: 0 },
    };
  }

  /**
   * Follows each head the desk put in a merge queue: records the merge, takes a blocked one out,
   * and says once when the queue dropped one.
   */
  private async followQueue(errors: string[]): Promise<void> {
    const { store, github, settings } = this.deps;
    for (const { repo, n, memory } of [...store.entries()]) {
      const sha = memory.mergeQueuedSha;
      const q = memory.mergeQueued;
      if (!sha || !q) continue;
      const clear = () => store.update(repo, n, { mergeQueuedSha: undefined, mergeQueued: undefined });
      try {
        const pull = await github.getPull(repo, n);
        if (pull.merged && pull.mergeCommitSha) {
          clear();
          store.update(repo, n, { mergedSha: pull.mergeCommitSha });
          if (q.by === 'qwen' || q.by === 'ci') store.ledgerMerged({ repo, pr: n, sha, tier: q.tier, by: q.by, mergedSha: pull.mergeCommitSha });
          this.state.merged++;
          await this.report(repo, n, { comment: `Merge desk: the queue merged \`${short(sha)}\` as \`${short(pull.mergeCommitSha)}\`.` });
          continue;
        }
        // Closed, pushed, or the queue setting is gone: the next decision starts fresh.
        const off = !settings.queueRepos?.has(repo);
        if (pull.state !== 'open' || pull.headSha !== sha || off) {
          if (off && pull.state === 'open' && (await github.inMergeQueue(repo, n))) await github.dequeue(repo, n);
          clear();
          continue;
        }
        const block = queueBlock(await this.facts(repo, n));
        const queued = await github.inMergeQueue(repo, n);
        if (block) {
          if (queued) await github.dequeue(repo, n);
          clear();
          await this.report(repo, n, { comment: `Merge desk: took \`${short(sha)}\` out of the merge queue: ${block}.` });
        } else if (!queued && !q.dropped) {
          // The head stays marked, so the desk does not add it again in a loop.
          store.update(repo, n, { mergeQueued: { ...q, dropped: true } });
          await this.report(repo, n, { comment: `Merge desk: the queue dropped \`${short(sha)}\` without merging it. Push again to retry.` });
        }
      } catch (err) {
        errors.push(`merge queue ${repo}#${n}: ${String(err)}`);
      }
    }
  }

  /** Reads one PR, decides, and acts. Returns the decision so a tap can explain itself. */
  async evaluate(repo: string, n: number): Promise<Decision> {
    const key = `${repo}#${n}`;
    if (this.busy.has(key)) return { kind: 'wait', reason: 'the desk is already acting on this PR' };
    this.busy.add(key);
    try {
      const f = await this.facts(repo, n);
      this.gradeQwen(repo, n, f);
      this.recordClaude(repo, n, f);
      this.recordCodex(repo, n, f);
      const d = decide(f);
      await this.act(repo, f, d);
      // Not awaited without a request: an extra tick would change when the desk's own queue jobs finish.
      if (f.queueRequest) await this.answerQueueRequest(repo, n, f, d);
      this.shadowQwen(repo, n, f, d);
      this.askHosted(repo, n, f, d);
      return d;
    } finally {
      this.busy.delete(key);
    }
  }

  /** A thread asked for this head to go in the merge queue (PET-1289). Adds it or says why not, once. */
  private async answerQueueRequest(repo: string, n: number, f: Facts, d: Decision): Promise<void> {
    const { store, log, settings } = this.deps;
    const req = f.queueRequest;
    if (!req || settings.mode !== 'on') return;
    if (store.get(repo, n).queueRequestDone === req.id || f.pull.state !== 'open') return;
    const done = () => store.update(repo, n, { queueRequestDone: req.id });
    const who = `${repo}#${n} at ${short(req.sha)}, asked by ${req.author} (${req.askedBy}) in ${req.url}`;
    const mem = store.get(repo, n);
    // Already added, by this request or by the desk's own decision.
    if (mem.mergeQueuedSha === req.sha && !mem.mergeQueued?.dropped) {
      log.info(`merge desk: queue request for ${who}: already in the queue`);
      done();
      return;
    }
    // `decide` waits on a dropped head, and `act` tries a tier 0 or 1 add once per head. Say so.
    const spent = mem.mergeQueuedSha === req.sha ? 'the queue dropped this head' : d.kind === 'merge' && mem.mergeFailedSha === req.sha ? 'adding this head failed once' : null;
    const verdict: RequestVerdict = spent ? { kind: 'refuse', why: `${spent}; push again` } : requestRefusal({ ...f, memory: mem }, req.sha);
    log.info(`merge desk: queue request for ${who}: ${verdict.kind}${verdict.kind === 'add' ? '' : `, ${verdict.why}`}`);
    if (verdict.kind === 'retry') return;
    // Marked first: a failure after this point is reported, and a new comment asks again.
    done();
    if (verdict.kind === 'refuse') {
      await this.report(repo, n, { comment: `Merge desk: not queueing \`${short(req.sha)}\`: ${verdict.why}. To ask again, post a new request.` });
      return;
    }
    await this.merge(repo, f, req.sha, `asked for by ${req.author} (${req.askedBy})`, verdict.by, true);
  }

  private link(repo: string, f: Facts): string {
    return `[${repo}#${f.pull.number}](${f.pull.htmlUrl})`;
  }

  private async act(repo: string, f: Facts, d: Decision): Promise<void> {
    const { store, notifier, log, settings } = this.deps;
    const n = f.pull.number;
    const mem = store.get(repo, n);
    switch (d.kind) {
      case 'skip':
      case 'wait':
        log.info(`merge desk: ${repo}#${n} at ${short(f.pull.headSha)}: ${d.kind}, ${d.reason}`);
        return;

      case 'queue': {
        // A call the quota held back is not a failed try.
        const tries = mem.queuedSha === d.sha && !mem.queueHeldUntil ? (mem.queueTries ?? 1) + 1 : 1;
        store.update(repo, n, { queuedSha: d.sha, queuedAt: new Date().toISOString(), queueTries: tries, queueRunning: true, queueFailedSha: undefined, queueFailedAt: undefined, queueHeldUntil: undefined });
        log.info(`merge desk: queueing Codex (${d.effort}) for ${repo}#${n} at ${short(d.sha)}`);
        const run = this.deps.codex
          .enqueue(repo, n, d.effort)
          .then((r) => this.afterQueue(repo, n, d.sha, r))
          .catch(async (err) => {
            // Whatever broke, the head must not wait forever on a review nobody is running.
            log.error(`merge desk: after the Codex queue for ${repo}#${n}: ${String(err)}`);
            // A newer head may have been queued since. Its state is not this job's to touch.
            if (store.get(repo, n).queuedSha !== d.sha) return;
            store.update(repo, n, { queueRunning: false });
            await this.reportQueueFailure(repo, n, d.sha, 'the desk failed while it checked the result', String(err)).catch((e) =>
              log.error(`merge desk: reporting the queue failure for ${repo}#${n}: ${String(e)}`),
            );
          });
        this.inflight.add(run);
        void run.finally(() => this.inflight.delete(run));
        return;
      }

      case 'qwen': {
        store.update(repo, n, { qwen: { sha: d.sha, verdict: 'running', at: new Date().toISOString() } });
        log.info(`merge desk: Codex is out for ${repo}#${n}; running the Qwen review at ${short(d.sha)}`);
        const run = this.runQwen(repo, n, d.sha, f.pull.title).catch((err) =>
          log.error(`merge desk: the Qwen review of ${repo}#${n}: ${String(err)}`),
        );
        this.inflight.add(run);
        void run.finally(() => this.inflight.delete(run));
        return;
      }

      case 'stop': {
        if (mem.stopReportedSha === d.sha) return;
        const links = d.rounds.map((r, i) => `[round ${i + 1}](${r.url}) at \`${short(r.commitId)}\``).join(', ');
        // Recorded first: the outbox owns the comment and the DM from here, and retries each.
        store.update(repo, n, { stopReportedSha: d.sha });
        await this.report(repo, n, {
          comment: `Merge desk: stopped after ${d.rounds.length} blocking Codex rounds (${links}). A person decides what happens next.`,
          dm: `**Merge desk** · ${this.link(repo, f)} stopped after ${d.rounds.length} blocking Codex rounds: ${links}`,
          buttons: [{ customId: buttonId('again', repo, n, d.sha), label: 'Review again', style: 'secondary' }],
        });
        return;
      }

      case 'ask': {
        if (mem.askedSha === d.sha) return;
        // A comment, not a DM: Pedro asked for no tap (2026-10-26). Open PR list merges after review.
        store.update(repo, n, { askedSha: d.sha });
        await this.report(repo, n, {
          comment: `Merge desk: not merging \`${short(d.sha)}\` automatically (${d.why}; tier ${f.classification.tier}, ${f.classification.pathCount} paths: ${f.classification.reasons.slice(0, 3).join('; ').slice(0, 400)}). ${reviewNote(d)}; checks ${f.checks.passed}/${f.checks.total} passed${gateNote(f)}.`,
        });
        return;
      }

      case 'merge': {
        // GitHub can list a PR as open for a moment after it merged. One merge per PR.
        if (mem.mergedSha) return;
        if (settings.mode === 'dry-run') {
          if (mem.askedSha === d.sha) return;
          await notifier.dm(
            `**Merge desk (dry run)** · would merge ${this.link(repo, f)} at \`${short(d.sha)}\`: tier ${f.classification.tier}, ${reviewNote(d)}, checks ${f.checks.passed}/${f.checks.total} passed${gateNote(f)}.`,
          );
          store.update(repo, n, { askedSha: d.sha });
          return;
        }
        if (mem.mergeFailedSha === d.sha) {
          // One failed attempt per head, already reported with a DM when it failed. The
          // merge waits for a person; a repeat refusal is not announced every poll.
          return;
        }
        await this.merge(repo, f, d.sha, `tier ${f.classification.tier}, merged without a tap`, d.by);
        return;
      }
    }
  }

  /**
   * Flags a fallback merge that a later commit reverted. It reads the newest 100 commit
   * subjects on the default branch of each repo that has an unchecked fallback merge, and says
   * how many it read, so an empty read cannot pass for "nothing reverted".
   */
  async checkLedgerOutcomes(): Promise<{ checked: number; reverted: number; read: number }> {
    const { store, github } = this.deps;
    const open = store.ledgerOpen();
    let reverted = 0;
    let read = 0;
    const subjects = new Map<string, string[]>();
    for (const row of open) {
      if (!subjects.has(row.repo)) {
        subjects.set(row.repo, await github.recentCommitSubjects(row.repo, await this.defaultBranch(row.repo)));
        read += subjects.get(row.repo)!.length;
      }
      const hit = subjects.get(row.repo)!.some((m) => /^Revert\b/i.test(m) && m.includes(`(#${row.pr})`));
      if (hit) {
        store.ledgerOutcome(row.id, 'reverted');
        reverted++;
      } else if (Date.now() - Date.parse(row.mergedAt!) > HOLD_AFTER_MS) {
        // Two weeks on main with no revert naming it. This says nothing about bugs fixed by a normal commit.
        store.ledgerOutcome(row.id, 'held');
      }
    }
    return { checked: open.length, reverted, read };
  }

  /**
   * PET-1237: writes the Claude line on the head to the review ledger, once, so Qwen's verdicts have
   * something to be scored against. It changes no decision. A hosted line is recorded where it is posted.
   */
  private recordClaude(repo: string, n: number, f: Facts): void {
    const { store, ledger, log } = this.deps;
    const sha = f.pull.headSha;
    const review = claudeOnHead(f.claude ?? [], sha, f.pull.author);
    if (!ledger || !review || review.hosted) return;
    const seen = f.memory.claudeSeen;
    if (seen?.sha === sha && seen.verdict === review.verdict) return;
    store.update(repo, n, { claudeSeen: { sha, verdict: review.verdict } });
    const forget = () => store.update(repo, n, { claudeSeen: undefined });
    const run = ledger
      .record({ repo, pr: n, sha, by: 'claude', type: reviewTypeOf(f.classification.tier, 'claude').type, state: 'done', verdict: review.verdict, requestedBy: 'desk-seen' })
      // A write that did not land is tried again on the next pass.
      .then((ok) => void (ok || forget()))
      .catch((err) => {
        forget();
        log.warn(`merge desk: recording the Claude review of ${repo}#${n} failed: ${String(err).slice(0, 200)}`);
      })
      .finally(() => this.inflight.delete(run));
    this.inflight.add(run);
  }

  /**
   * Writes the Codex review of the head to the ledger, once per review. The startup backfill is off by default, so
   * this is the record of a review the desk queued. Like `recordClaude`, it changes no decision.
   */
  private recordCodex(repo: string, n: number, f: Facts): void {
    const { store, ledger, log } = this.deps;
    const sha = f.pull.headSha;
    const review = f.codex.filter((r) => r.commitId === sha).at(-1);
    if (!ledger || !review || f.memory.codexSeen === review.url) return;
    store.update(repo, n, { codexSeen: review.url });
    const forget = () => store.update(repo, n, { codexSeen: undefined });
    const run = ledger
      .record({ repo, pr: n, sha, by: 'codex', type: reviewTypeOf(f.classification.tier, 'codex').type, state: 'done', verdict: review.verdict, url: review.url, requestedBy: 'desk-seen' })
      .then((ok) => void (ok || forget()))
      .catch((err) => {
        forget();
        log.warn(`merge desk: recording the Codex review of ${repo}#${n} failed: ${String(err).slice(0, 200)}`);
      })
      .finally(() => this.inflight.delete(run));
    this.inflight.add(run);
  }

  /**
   * Records Codex's verdict beside Qwen's on each head both read (PET-899). It stores verdict
   * words only. Nothing here feeds a Qwen prompt; see `codex-grades.ts`.
   */
  private gradeQwen(repo: string, n: number, f: Facts): void {
    const { grades, store, log } = this.deps;
    if (!grades || f.codex.length === 0) return;
    try {
      // A row made by the merge alone (judged_at equals merged_at) holds a placeholder word, not a Qwen verdict.
      const judged = store.ledgerForPr(repo, n).filter((r) => r.judgedAt !== r.mergedAt);
      for (const row of judged) {
        const review = f.codex
          .filter((r) => r.commitId === row.sha)
          .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt))[0];
        if (review && grades.record({ repo, pr: n, sha: row.sha, qwen: row.verdict, codex: review.verdict, codexUrl: review.url })) {
          log.info(`merge desk: Codex graded the Qwen verdict on ${repo}#${n} at ${short(row.sha)}`);
        }
      }
    } catch (err) {
      log.warn(`merge desk: recording a Codex grade for ${repo}#${n} failed: ${String(err)}`);
    }
  }

  /** Agreement between Codex and Qwen, for a person to read. Null when grading is off. */
  codexGrades(): GradeSummary | null {
    return this.deps.grades?.summary() ?? null;
  }

  /** What the Insight tab shows about the fallback: every count says what it covers. */
  qwenLedger(): QwenLedger {
    // The record-only rows are not fallback verdicts, so these counts leave them out.
    const rows = this.deps.store.ledger().filter((r) => r.by !== 'shadow');
    const qwen = rows.filter((r) => r.by === 'qwen');
    const count = (v: string) => qwen.filter((r) => r.verdict === v).length;
    const merged = rows.filter((r) => r.mergedAt);
    return {
      judged: qwen.length,
      clean: count('clean'),
      block: count('block'),
      unreadable: count('unreadable'),
      tooLarge: count('too-large'),
      mergedByQwen: merged.filter((r) => r.by === 'qwen').length,
      mergedByCiOnly: merged.filter((r) => r.by === 'ci').length,
      reverted: merged.filter((r) => r.outcome === 'reverted').length,
      since: rows.length ? rows[rows.length - 1]!.judgedAt : null,
      recent: rows.slice(0, 10).map((r) => ({ repo: r.repo, pr: r.pr, by: r.by, verdict: r.verdict, merged: !!r.mergedAt, outcome: r.outcome, at: r.judgedAt })),
    };
  }

  /** One record-only review at a time: a poll over many PRs must not queue them all on one GPU. */
  private shadowBusy = false;

  /**
   * CHG-0027: asks Qwen about an open head and only records the answer, so it can be scored
   * against the other reviewers. It sets no memory `decide` reads, posts no comment and merges nothing.
   */
  private shadowQwen(repo: string, n: number, f: Facts, d: Decision): void {
    const { settings, shadowReviewer: qwen, store, log } = this.deps;
    const { pull } = f;
    const sha = pull.headSha;
    if (!settings.qwenShadow || !qwen || this.shadowBusy) return;
    if (pull.state !== 'open' || pull.merged || pull.draft || pull.headRepo.toLowerCase() !== f.repoFullName.toLowerCase()) return;
    // The fallback pass reads this head itself.
    if (d.kind === 'qwen' || f.memory.qwen?.sha === sha) return;
    const prior = f.memory.qwenShadow?.sha === sha ? f.memory.qwenShadow : undefined;
    if (prior && (prior.done || prior.tries >= QWEN_MAX_TRIES)) return;
    this.shadowBusy = true;
    const tries = (prior?.tries ?? 0) + 1;
    const run = (async () => {
      store.update(repo, n, { qwenShadow: { sha, tries } });
      const verdict = await qwen.review({ title: pull.title, diff: await this.deps.github.diff(repo, n) });
      // The diff endpoint returns the head of the moment. After a push, the answer has no known head.
      if ((await this.deps.github.getPull(repo, n)).headSha !== sha) return;
      if (verdict === 'unreadable' && tries < QWEN_MAX_TRIES) return;
      store.update(repo, n, { qwenShadow: { sha, tries, done: true } });
      // A fallback verdict that arrived meanwhile owns the row.
      if (store.get(repo, n).qwen?.sha !== sha) store.ledgerJudge({ repo, pr: n, sha, tier: f.classification.tier, by: 'shadow', verdict });
      const journalled = await this.journalQwen(repo, n, sha, f.classification.tier, verdict, 'desk-shadow');
      log.info(`merge desk: recorded a Qwen verdict on ${repo}#${n} at ${short(sha)}${journalled ? '' : ' in the desk table only'}; it decides nothing`);
    })()
      .catch((err) => log.warn(`merge desk: the record-only Qwen review of ${repo}#${n} failed: ${String(err).slice(0, 200)}`))
      .finally(() => {
        this.shadowBusy = false;
        this.inflight.delete(run);
      });
    this.inflight.add(run);
  }

  /** One hosted review at a time, and at most `dailyMax` calls a UTC day since the last start. */
  private hostedBusy = false;
  private hostedDay = { day: '', calls: 0 };

  /**
   * CHG-0027: for a tier 1 head that waits for a Claude review, asks a hosted model and posts
   * the line the desk reads. It merges nothing itself. The gateway's monthly cap bounds the spend.
   */
  private askHosted(repo: string, n: number, f: Facts, d: Decision): void {
    const { settings, hosted, store, log } = this.deps;
    const sha = f.pull.headSha;
    const cfg = settings.hostedReview;
    if (!cfg || !hosted || this.hostedBusy) return;
    if (d.kind !== 'wait' || d.reason !== WAITING_FOR_CLAUDE || f.classification.tier !== 1) return;
    const prior = f.memory.hosted?.sha === sha ? f.memory.hosted : undefined;
    if (prior && (prior.done || prior.tries >= 2)) return;
    // A block on any head of this PR is for a person or a thread to answer, never for this model to clear.
    if (f.claude?.some((c) => c.verdict === 'changes-requested')) return;
    const seen = f.memory.hostedSeen?.sha === sha ? Date.parse(f.memory.hostedSeen.at) : null;
    if (seen === null) store.update(repo, n, { hostedSeen: { sha, at: new Date().toISOString() } });
    if (Date.now() - (seen ?? Date.now()) < cfg.afterMs) return;
    const day = new Date().toISOString().slice(0, 10);
    if (this.hostedDay.day !== day) this.hostedDay = { day, calls: 0 };
    if (this.hostedDay.calls >= cfg.dailyMax) return;
    this.hostedBusy = true;
    const tries = (prior?.tries ?? 0) + 1;
    const run = (async () => {
      store.update(repo, n, { hosted: { sha, tries } });
      const diff = await this.deps.github.diffAt(repo, f.pull.baseRef, sha);
      // A binary file reads as "Binary files differ", which is no review of it.
      if (diff.length > HOSTED_MAX_DIFF_CHARS || /^(Binary files |GIT binary patch)/m.test(diff)) {
        store.update(repo, n, { hosted: { sha, tries, done: true } });
        log.info(`merge desk: ${repo}#${n} gets no hosted review: ${diff.length} characters, or it holds a binary file`);
        return;
      }
      this.hostedDay.calls++;
      const r = await hosted.review({ title: f.pull.title, diff });
      log.info(`merge desk: hosted review of ${repo}#${n} at ${short(sha)} by ${hosted.provider}: ${r.verdict}, ${diff.length} characters, ${r.costUsd === null ? 'cost not reported' : `$${r.costUsd.toFixed(4)}`}`);
      if (r.verdict === 'unreadable') return;
      // A push, or another reviewer's line, while the model ran makes this answer the wrong one to post:
      // the newest line wins, so ours must never land on top of a person's "Changes requested".
      const now = await this.facts(repo, n);
      const after = decide(now);
      const blocked = (await this.deps.github.listReviews(repo, n)).some((x) => x.state === 'CHANGES_REQUESTED');
      if (blocked || now.pull.headSha !== sha || after.kind !== 'wait' || after.reason !== WAITING_FOR_CLAUDE) return;
      await this.deps.github.comment(repo, n, hostedComment(sha, hosted.provider, { ...r, verdict: r.verdict }));
      store.update(repo, n, { hosted: { sha, tries, done: true } });
      await this.deps.ledger?.record({
        repo,
        pr: n,
        sha,
        by: 'claude',
        type: reviewTypeOf(1, 'claude').type,
        state: 'done',
        verdict: r.verdict === 'clean' ? 'no-blocking' : 'changes-requested',
        requestedBy: 'desk-hosted',
      });
    })()
      .catch((err) => log.warn(`merge desk: the hosted review of ${repo}#${n} failed: ${String(err).slice(0, 200)}`))
      .finally(() => {
        this.hostedBusy = false;
        this.inflight.delete(run);
      });
    this.inflight.add(run);
  }

  /** Writes one Qwen verdict to the review ledger. False when the ledger is off or the write failed. */
  private async journalQwen(repo: string, n: number, sha: string, tier: number, verdict: QwenVerdict, requestedBy: string): Promise<boolean> {
    return (
      (await this.deps.ledger?.record({
        repo,
        pr: n,
        sha,
        by: 'qwen',
        type: reviewTypeOf(tier, 'qwen').type,
        state: 'done',
        verdict: verdict === 'clean' ? 'no-blocking' : verdict === 'block' ? 'changes-requested' : verdict,
        requestedBy,
      })) ?? false
    );
  }

  /** Runs the Qwen pass on one head, records the word, comments, and decides again. */
  private async runQwen(repo: string, n: number, sha: string, title: string): Promise<void> {
    const { store, github, qwen } = this.deps;
    if (!qwen) return;
    let verdict: QwenVerdict = 'unreadable';
    try {
      verdict = await qwen.review({ title, diff: await github.diff(repo, n) });
    } catch (err) {
      this.deps.log.warn(`merge desk: Qwen review of ${repo}#${n} failed: ${String(err)}`);
    }
    // A push while it ran makes this verdict about an old head. Keep it, but it never matches the new SHA.
    const tries = (store.get(repo, n).qwen?.sha === sha ? store.get(repo, n).qwen?.tries ?? 0 : 0) + 1;
    store.update(repo, n, { qwen: { sha, verdict, at: new Date().toISOString(), tries } });
    store.ledgerJudge({ repo, pr: n, sha, tier: 1, by: 'qwen', verdict });
    await this.journalQwen(repo, n, sha, 1, verdict, 'desk-fallback');
    // The verdict is saved first: a failed comment must not lose it or skip the decision.
    await this.report(repo, n, {
      comment: `Merge desk: Codex is out, so a local Qwen review read \`${short(sha)}\` and answered **${verdict}**. ${verdict === 'clean' ? 'Checks and the other gates still decide the merge.' : verdict === 'unreadable' && tries < 3 ? 'The desk tries again in about ten minutes.' : 'The PR waits for a push or a person.'}`,
    }).catch((err) => this.deps.log.error(`merge desk: commenting the Qwen verdict on ${repo}#${n}: ${String(err)}`));
    if ((await github.getPull(repo, n)).headSha === sha) await this.evaluate(repo, n);
  }

  private async afterQueue(repo: string, n: number, sha: string, r: QueueResult): Promise<void> {
    const { store, github, log } = this.deps;
    const mem = store.get(repo, n);
    // A push queued a newer head while this job ran. That job owns the queue state now.
    if (mem.queuedSha !== sha) {
      log.info(`merge desk: the Codex queue for ${repo}#${n} at ${short(sha)} finished after a newer head was queued`);
      return;
    }
    store.update(repo, n, { queueRunning: false });
    if (r.ok) {
      // Codex reviews whatever the head is when it starts. Check it reviewed this one, after
      // any Review again tap, so an old verdict on the same head doesn't count.
      const since = mem.requeueSha === sha ? Date.parse(mem.requeuedAt ?? '') || 0 : 0;
      const reviewed = codexReviews(await github.listReviews(repo, n)).some(
        (x) => x.commitId === sha && Date.parse(x.submittedAt) > since,
      );
      const pull = await github.getPull(repo, n);
      if (reviewed || pull.headSha !== sha) {
        await this.evaluate(repo, n);
        return;
      }
      r = { ok: false, exitCode: 0, tail: `codex-review exited 0, but no Codex review of ${short(sha)} appeared` };
    }
    if (r.heldUntil) {
      // No comment and no DM: every open PR waits for the same reset, and the desk queues each one then.
      store.update(repo, n, { queueFailedSha: sha, queueFailedAt: new Date().toISOString(), queueHeldUntil: r.heldUntil });
      log.info(`merge desk: ${repo}#${n} at ${short(sha)} waits for Codex quota until ${r.heldUntil}`);
      return;
    }
    log.warn(`merge desk: Codex queue for ${repo}#${n} at ${short(sha)} failed: exit ${r.exitCode}`);
    await this.reportQueueFailure(repo, n, sha, `exit ${r.exitCode ?? 'killed'}`, r.tail);
  }

  /** Marks the head's queue failed, then one comment and one DM with a button to queue again. */
  private async reportQueueFailure(repo: string, n: number, sha: string, why: string, tail: string): Promise<void> {
    this.deps.store.update(repo, n, { queueFailedSha: sha, queueFailedAt: new Date().toISOString() });
    // The desk retries a failed call itself. Report the first failure and the last, not the ones between.
    const tries = this.deps.store.get(repo, n).queueTries ?? 1;
    if (tries > 1 && tries < QUEUE_MAX_TRIES) {
      this.deps.log.warn(`merge desk: Codex queue call ${tries} of ${QUEUE_MAX_TRIES} for ${repo}#${n} failed (${why}); retrying`);
      return;
    }
    const detail = tail ? `\n\n\`\`\`\n${tail}\n\`\`\`` : '';
    // A quota refusal fails every open PR the same way until the quota resets. Each PR keeps
    // its comment; Pedro gets one DM per six hours, not one per PR and head.
    const quota = /rate_limit_reached|codex-quota/.test(tail);
    const quotaDmDue = Date.now() - this.lastQuotaDmAt > QUOTA_DM_INTERVAL_MS;
    if (quota && quotaDmDue) this.lastQuotaDmAt = Date.now();
    const quiet = quota && !quotaDmDue;
    const note = quota ? ' Codex is out of quota, so every open PR fails the same way. The PR comments carry the detail; this is the only DM for six hours.' : '';
    await this.report(repo, n, {
      comment: `Merge desk: queueing a Codex review of \`${short(sha)}\` failed (${why}). Nothing merges until a review of the head exists.${detail}`,
      ...(quiet
        ? {}
        : {
            dm: `**Merge desk** · Codex queue failed for [${repo}#${n}](https://github.com/${this.deps.settings.org}/${repo}/pull/${n}) at \`${short(sha)}\` (${why}).${note}`,
            buttons: [{ customId: buttonId('again', repo, n, sha), label: 'Review again', style: 'secondary' }],
          }),
    });
  }

  private async merge(repo: string, f: Facts, sha: string, how: string, by: 'codex' | 'qwen' | 'ci' | 'claude' = 'codex', requested = false): Promise<{ ok: boolean; message: string }> {
    const { github, store } = this.deps;
    const n = f.pull.number;
    const evidence = `tier ${f.classification.tier}; review type ${reviewTypeLabel(f.classification.tier, by)}; ${by === 'codex' ? `Codex ${f.codex.find((r) => r.commitId === sha)?.verdict ?? 'unknown'}` : by === 'claude' ? `Claude review: No blocking findings (${f.claude?.find((r) => r.verdict === 'no-blocking' && sha.toLowerCase().startsWith(r.sha))?.url ?? 'link unknown'})` : by === 'qwen' ? 'Codex out, Qwen VERDICT: CLEAN' : 'Codex out, CI only (tier 0)'} at ${short(sha)}; ${f.checks.passed}/${f.checks.total} checks passed${gateNote(f)}; 0 open threads`;
    // The approval satisfies a required review where one exists, and records the evidence
    // where none does.
    const fail = async (why: string) => {
      const msg = `Merge desk: merging \`${short(sha)}\` failed: ${why}`;
      store.update(repo, n, { mergeFailedSha: sha });
      await this.report(repo, n, { comment: msg, dm: `**Merge desk** · ${this.link(repo, f)}: merge failed: ${why.slice(0, 200)}` });
      return { ok: false, message: msg };
    };
    // A thread may have queued a Codex second opinion after facts() read the memory. Read it again
    // right before the approval, so a mark saved in that window still holds the merge.
    // A requested head passed `requestRefusal`, which lets Claude stand in only while Codex is out.
    // A requested one stops only for a second opinion asked for since the desk read the PR.
    if (by === 'claude' && store.get(repo, n).secondOpinionAt !== (requested ? f.memory.secondOpinionAt : undefined)) {
      this.deps.log.info(`merge desk: ${repo}#${n} got a Codex second opinion while the desk decided; waiting for Codex`);
      return { ok: false, message: 'A Codex second opinion was queued for this PR, so it waits for Codex.' };
    }
    // Every path to a merge or the queue comes through here: the poll, a Discord tap and a request.
    if (HUMAN_APPROVAL_REPOS.has(repo)) {
      // Read right before the merge, so a dismissed approval counts. A failed read throws, and nothing merges.
      if (!approvedByPerson(await github.listReviews(repo, n), sha)) {
        const how = HUMAN_APPROVERS.has(f.pull.author.toLowerCase())
          ? 'GitHub does not let you approve your own PR, so merge it yourself'
          : 'waits for your approval on GitHub';
        const message = `\`${short(sha)}\`: ${how}. The desk does not approve or merge in ${repo} without that approval.`;
        if (store.get(repo, n).approvalAskedSha !== sha) {
          store.update(repo, n, { approvalAskedSha: sha });
          await this.report(repo, n, { comment: `Merge desk: ${message} ${evidence}.` });
        }
        return { ok: false, message };
      }
    } else {
      try {
        await github.approve(repo, n, sha, `Merge desk: ${evidence}.`);
      } catch (err) {
        return fail(`the approval was refused: ${String(err)}`);
      }
    }
    if (this.deps.settings.queueRepos?.has(repo)) {
      try {
        await github.enqueue(repo, n, sha);
      } catch (err) {
        // A timed-out request may still have added it.
        if (!(await github.inMergeQueue(repo, n).catch(() => false))) return fail(String(err));
      }
      // The queue merges later, on its own checks. The desk records the add, not a merge.
      store.update(repo, n, { mergeQueuedSha: sha, mergeQueued: { tier: f.classification.tier, by, ...(requested ? { requested, secondOpinionAt: f.memory.secondOpinionAt } : {}) } });
      await this.report(repo, n, { comment: `Merge desk: added \`${short(sha)}\` to the merge queue (${how}; ${evidence}).` });
      return { ok: true, message: `Added ${short(sha)} to the merge queue.` };
    }
    let result: Awaited<ReturnType<GitHubApp['merge']>>;
    try {
      result = await github.merge(repo, n, sha, f.pull.title);
    } catch (err) {
      // A timed-out request may still have merged. Read the PR before calling it failed.
      const after = await github.getPull(repo, n).catch(() => null);
      if (!after?.merged || !after.mergeCommitSha || after.headSha !== sha) {
        return fail(after ? `the merge request failed and the PR is not merged: ${String(err)}` : `the merge request failed, and reading the PR back failed too: ${String(err)}`);
      }
      result = { ok: true, sha: after.mergeCommitSha };
    }
    if (!result.ok) return fail(`HTTP ${result.status} ${result.message}`);
    // MERGED is a fact about the PR. This is the fact about the branch.
    let landed = await github.onBranch(repo, result.sha, f.defaultBranch).catch(() => false);
    if (!landed) {
      await new Promise((r) => setTimeout(r, 3000));
      landed = await github.onBranch(repo, result.sha, f.defaultBranch).catch(() => false);
    }
    const where = landed ? `on \`${f.defaultBranch}\`` : `but I could not confirm it is on \`${f.defaultBranch}\``;
    store.update(repo, n, { mergedSha: result.sha });
    // The ledger measures the Qwen and CI-only fallbacks. A Codex or Claude merge is not a row in it.
    if (by === 'qwen' || by === 'ci') {
      try {
        store.ledgerMerged({ repo, pr: n, sha, tier: f.classification.tier, by, mergedSha: result.sha });
      } catch (err) {
        // The PR is merged. A ledger write that fails must not skip the report below.
        this.deps.log.error(`merge desk: the ledger write for ${repo}#${n} failed: ${String(err)}`);
      }
    }
    this.state.merged++;
    await this.report(repo, n, {
      comment: `Merge desk: merged as \`${short(result.sha)}\` ${where} (${how}; ${evidence}).`,
    });
    return { ok: true, message: `Merged as ${short(result.sha)} ${where}.` };
  }

  /** Pedro tapped a button. Every fact is read again; the tap approves one SHA and no other. */
  async tap(customId: string): Promise<string> {
    const p = parseButtonId(customId);
    if (!p) return 'That button is not one the merge desk sent.';
    if (!this.deps.settings.repos.includes(p.repo)) return `${p.repo} is not on DESK_REPOS.`;
    const key = `${p.repo}#${p.n}`;
    if (this.busy.has(key)) return 'The desk is acting on this PR right now. Tap again in a minute.';

    if (p.action === 'again') {
      const mem = this.deps.store.get(p.repo, p.n);
      const f = await this.facts(p.repo, p.n);
      if (f.pull.headSha !== p.sha) return `The head moved to \`${short(f.pull.headSha)}\`, so this stop no longer applies.`;
      if (mem.queueRunning && mem.queuedSha === p.sha) return 'Codex is already reviewing this head.';
      // Grant a round only when the stop is what holds it; a failed queue needs none.
      const rounds = blockingRounds(f.codex).length;
      const extraRounds = Math.max(mem.extraRounds ?? 0, rounds - MAX_ROUNDS + 1);
      this.deps.store.update(p.repo, p.n, {
        extraRounds,
        stopReportedSha: undefined,
        queuedSha: undefined,
        queueFailedSha: undefined,
        queueHeldUntil: undefined,
        qwen: undefined,
        requeueSha: p.sha,
        requeuedAt: new Date().toISOString(),
      });
      this.deps.releaseCodexHold?.();
      const d = await this.evaluate(p.repo, p.n);
      return d.kind === 'queue' ? 'Queued one more Codex round.' : `Granted one more round; the desk says: ${describe(d)}.`;
    }

    this.busy.add(key);
    try {
      const f = await this.facts(p.repo, p.n);
      if (f.pull.headSha !== p.sha) {
        return `Not merged: the head moved from \`${short(p.sha)}\` to \`${short(f.pull.headSha)}\`. Codex reviews the new head first.`;
      }
      const d = decide(f);
      if ((d.kind !== 'ask' && d.kind !== 'merge') || d.sha !== p.sha) return `Not merged: ${describe(d)}.`;
      if (this.deps.settings.mode === 'dry-run') return `Dry run: every gate passed at \`${short(p.sha)}\`, and nothing was merged.`;
      return (await this.merge(p.repo, f, p.sha, 'merged on your tap', d.by)).message;
    } finally {
      this.busy.delete(key);
    }
  }
}

function describe(d: Decision): string {
  switch (d.kind) {
    case 'skip':
    case 'wait':
      return d.reason;
    case 'queue':
      return 'no Codex review of the head yet';
    case 'qwen':
      return 'Codex is out; the Qwen review is starting';
    case 'stop':
      return `stopped after ${d.rounds.length} blocking Codex rounds`;
    case 'merge':
    case 'ask':
      return 'ready';
  }
}


/** Says which checks the gate examined, and which skipped by workflow condition. Empty when the required list was unreadable. */
function gateNote(f: Facts): string {
  const g = checkGate(f);
  if (!g.examined.length) return '';
  return ` (required: ${g.examined.join(', ')}${g.ignored.length ? `; not required, skipped by workflow condition: ${g.ignored.join(', ')}` : ''})`;
}

function reviewNote(d: { by: 'codex' | 'qwen' | 'ci' | 'claude'; review: { verdict: string; url: string } | null }): string {
  if (d.by === 'claude') return 'Claude review: No blocking findings';
  if (d.by === 'codex' && d.review) return `Codex: [${d.review.verdict}](${d.review.url})`;
  return d.by === 'qwen' ? 'Codex out; Qwen VERDICT: CLEAN' : 'Codex out; CI only (tier 0)';
}

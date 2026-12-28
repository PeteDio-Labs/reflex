/**
 * Second-opinion Codex reviews, requested by a thread (not by the merge desk's poll).
 *
 * WHY. Claude's review is the review of record. Codex is an optional second opinion, and a
 * thread asks for one when it wants it. Threads cannot reach codex-248, but this process can:
 * the desk's CodexQueue already holds the forced-command key (roles/codex, PET-591). A thread
 * reaches it through Pulse's `request_codex_review` tool, which calls /v1/codex-review.
 *
 * ⚠ SAME PATH, SAME LIMITS. The request goes through the desk's own CodexQueue, so it runs one
 * review at a time and the gate's repo-name check applies. It is also limited to DESK_REPOS,
 * so a caller cannot name a repository the desk does not watch.
 *
 * ⚠ THE RESULT IS THE REVIEW ON GITHUB, NOT THE EXIT CODE. A zero exit with no Codex review
 * of the head is a failure here, as it is in the desk (the recurring green-over-nothing bug).
 * Quota refusals are reported as `rate_limited`, apart from other failures.
 *
 * ⚠ A RESTART MUST NOT DROP A REQUEST (PET-1143). Each unfinished one is also saved in the desk's store, and
 * `resume` queues it again after a restart. After MAX_AGE_MS it is dropped, and the log and ledger say so.
 * The wait before `resume` (RESUME_AFTER_MS) lets a run that outlived the restart on 248 post its review first.
 */
import { codexReviews, priorityOf, type CodexQueue, type CodexReview, type Effort } from './codex.js';
import type { GitHubApp } from './github.js';
import type { ReviewLedger, ReviewState } from './review-ledger.js';
import type { DeskStore } from './store.js';

export type RequestState = 'queued' | 'done' | 'failed' | 'rate_limited';

export interface ReviewRequest {
  repo: string;
  pr: number;
  sha: string;
  effort: Effort;
  /** `queued` covers both waiting for the gate's lock and running: the gate does not say which. */
  state: RequestState;
  requestedAt: string;
  finishedAt?: string;
  /** For failed and rate_limited: the last lines of the gate's output. For done: the verdict. */
  detail?: string;
  /** For rate_limited: the window codex-quota says refused the run, such as `5-hour` or `weekly`. */
  blockedBy?: string;
  /** For rate_limited: codex-quota's per-window lines (used %, reset in ET), so a thread reports the real limit. */
  limits?: string[];
  /** For rate_limited: the request stays saved, and runs again at this time (ISO). */
  heldUntil?: string;
}

/** Reads codex-quota's `BLOCKED BY:` line and its per-window lines out of the gate's output. */
export function parseQuota(tail: string): { blockedBy?: string; limits: string[] } {
  const lines = tail.split('\n').map((l) => l.trim());
  const blocked = lines.find((l) => l.startsWith('BLOCKED BY:'));
  const limits = lines.filter((l) => /% used, limit [\d.]+%, resets /.test(l) || /^(5-hour|weekly): not in the answer/.test(l));
  return { blockedBy: blocked?.slice('BLOCKED BY:'.length).trim(), limits };
}

export type RequestOutcome =
  | { kind: 'queued'; request: ReviewRequest }
  | { kind: 'already-queued'; request: ReviewRequest }
  | { kind: 'already-reviewed'; sha: string; review: CodexReview }
  | { kind: 'refused'; reason: string };

export interface RequestDeps {
  queue: Pick<CodexQueue, 'enqueue'>;
  github: Pick<GitHubApp, 'getPull' | 'listReviews'>;
  /** DESK_REPOS and DESK_REVIEW_ONLY_REPOS: the only repositories a request may name. */
  repos: string[];
  log: { info(m: string): void; warn(m: string): void; error(m: string): void };
  /** Called once a request will queue, before the queue call, so the desk knows Codex is required for the PR. */
  onQueued?: (repo: string, pr: number, sha: string) => void;
  /** The reset time while the queue holds Codex calls, or null. Absent means a held request stays held. */
  held?: () => string | null;
  now?: () => Date;
  /** CHG-0024: every request and result is also a journal record. A failed write never changes the request. */
  ledger?: ReviewLedger;
  /** PET-1143: where an unfinished request is saved. */
  saved?: Pick<DeskStore, 'codexPending' | 'codexSave' | 'codexDone'>;
}

const QUOTA = /rate_limit_reached|codex-quota/;
const KEEP = 200;
/** A day, or longer when the weekly quota holds a request: that window resets within a week. */
const MAX_AGE_MS = 8 * 24 * 3600_000;
export const RESUME_AFTER_MS = 15 * 60_000;

export class CodexReviewRequests {
  private readonly requests = new Map<string, ReviewRequest>();
  /** A request is in flight from its first call until it has decided to queue or not. A concurrent call for the same PR waits on it, so two POSTs cannot both queue. */
  private readonly deciding = new Map<string, Promise<RequestOutcome>>();

  constructor(private readonly deps: RequestDeps) {}

  private key(repo: string, pr: number): string {
    return `${repo}#${pr}`;
  }

  async request(repo: string, pr: number, effort: Effort = 'medium', since?: string): Promise<RequestOutcome> {
    const key = this.key(repo, pr);
    const running = this.deciding.get(key);
    if (running) {
      const first = await running;
      return first.kind === 'queued' ? { kind: 'already-queued', request: first.request } : first;
    }
    const decision = this.decide(repo, pr, effort, since);
    this.deciding.set(key, decision);
    try {
      return await decision;
    } finally {
      this.deciding.delete(key);
    }
  }

  /** Queues every saved request that never got a result. Returns what it read, so zero and unread differ. */
  async resume(): Promise<{ read: number; queued: number; settled: number; dropped: number; failed: number }> {
    const rows = this.deps.saved?.codexPending() ?? [];
    const out = { read: rows.length, queued: 0, settled: 0, dropped: 0, failed: 0 };
    const now = this.deps.now?.() ?? new Date();
    for (const row of rows) {
      const name = `${row.repo}#${row.n}`;
      if (now.getTime() - Date.parse(row.since) > MAX_AGE_MS) {
        this.deps.saved!.codexDone(row.repo, row.n);
        this.deps.log.error(`codex second opinion: DROPPED ${name}, asked ${row.since}, with no result in eight days. Request it again.`);
        void this.deps.ledger?.record({ repo: row.repo, pr: row.n, sha: row.sha, by: 'codex', type: 'R3', state: 'failed', effort: row.effort, verdict: 'dropped', requestedBy: 'thread' });
        out.dropped++;
        continue;
      }
      try {
        const r = await this.request(row.repo, row.n, row.effort, row.since);
        if (r.kind === 'queued' || r.kind === 'already-queued') out.queued++;
        else {
          this.deps.saved!.codexDone(row.repo, row.n);
          out.settled++;
        }
      } catch (err) {
        this.deps.log.error(`codex second opinion: could not resume ${name}, it stays saved: ${String(err).slice(0, 200)}`);
        out.failed++;
      }
    }
    return out;
  }

  private async decide(repo: string, pr: number, effort: Effort, since: string | undefined): Promise<RequestOutcome> {
    if (!this.deps.repos.includes(repo)) return { kind: 'refused', reason: `${repo} is not on the desk's repository list (${this.deps.repos.join(', ')})` };
    const pull = await this.deps.github.getPull(repo, pr);
    if (pull.state !== 'open' || pull.merged) return { kind: 'refused', reason: `${repo}#${pr} is not open` };
    const sha = pull.headSha;

    const onHead = codexReviews(await this.deps.github.listReviews(repo, pr)).filter((r) => r.commitId === sha);
    if (onHead.length > 0) return { kind: 'already-reviewed', sha, review: onHead[onHead.length - 1]! };

    const prior = this.requests.get(this.key(repo, pr));
    const waiting = Date.parse(prior?.heldUntil ?? '') > (this.deps.now?.() ?? new Date()).getTime() && this.deps.held?.() !== null;
    if (prior && prior.sha === sha && (prior.state === 'queued' || waiting)) return { kind: 'already-queued', request: prior };

    const request: ReviewRequest = { repo, pr, sha, effort, state: 'queued', requestedAt: (this.deps.now?.() ?? new Date()).toISOString() };
    this.requests.set(this.key(repo, pr), request);
    this.prune();
    this.deps.saved?.codexSave({ repo, n: pr, effort, sha, since: since ?? request.requestedAt });
    this.deps.onQueued?.(repo, pr, sha);
    void this.deps.ledger?.record({ repo, pr, sha, by: 'codex', type: 'R3', state: 'queued', effort, requestedBy: 'thread' });
    this.deps.log.info(`codex second opinion: queueing (${effort}) for ${repo}#${pr} at ${sha.slice(0, 7)}`);
    void this.run(request, since ?? request.requestedAt, priorityOf(pull));
    return { kind: 'queued', request };
  }

  private async run(request: ReviewRequest, since: string, priority: number): Promise<void> {
    const { repo, pr, sha } = request;
    const finish = (state: RequestState, detail: string) => {
      request.state = state;
      request.detail = detail;
      request.finishedAt = (this.deps.now?.() ?? new Date()).toISOString();
      // A newer head's request may have replaced this one; its saved row stays until it finishes.
      if (this.requests.get(this.key(repo, pr)) === request) this.deps.saved?.codexDone(repo, pr);
      void this.deps.ledger?.record({
        repo, pr, sha, by: 'codex', type: 'R3', state: state as ReviewState, effort: request.effort,
        verdict: state === 'done' ? detail : undefined,
        blockedBy: request.blockedBy?.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, ''), requestedBy: 'thread',
      });
    };
    try {
      const r = await this.deps.queue.enqueue(repo, pr, request.effort, priority);
      if (!r.ok && r.heldUntil) {
        this.holdUntil(request, r.heldUntil, since);
        return;
      }
      if (!r.ok) {
        const quota = QUOTA.test(r.tail);
        const q = quota ? parseQuota(r.tail) : undefined;
        // Set before finish(), because finish() writes the ledger record that carries the window.
        if (q?.blockedBy) request.blockedBy = q.blockedBy;
        if (q && q.limits.length > 0) request.limits = q.limits;
        finish(quota ? 'rate_limited' : 'failed', quota ? `Codex refused the run${q?.blockedBy ? `: blocked by ${q.blockedBy}` : ' (the gate output names no window)'}. ${r.tail}` : `codex-review exited ${r.exitCode ?? 'killed'}. ${r.tail}`);
        this.deps.log.warn(`codex second opinion: ${repo}#${pr} at ${sha.slice(0, 7)} ${request.state}`);
        return;
      }
      const reviewed = codexReviews(await this.deps.github.listReviews(repo, pr)).filter((x) => x.commitId === sha);
      if (reviewed.length > 0) {
        finish('done', reviewed[reviewed.length - 1]!.verdict);
        return;
      }
      // Codex reviews the head at the time it starts. A push while it ran moves the head.
      const head = (await this.deps.github.getPull(repo, pr)).headSha;
      finish('failed', head !== sha ? `the head moved to ${head.slice(0, 7)} while Codex ran, so it reviewed a different commit` : `codex-review exited 0, but no Codex review of ${sha.slice(0, 7)} appeared`);
    } catch (err) {
      finish('failed', `the request failed while it checked the result: ${err instanceof Error ? err.message : String(err)}`.slice(0, 400));
      this.deps.log.error(`codex second opinion: ${repo}#${pr}: ${String(err)}`);
    }
  }

  /**
   * Keeps the saved row and asks again at the reset time, unless a newer request replaced this one. It goes through
   * `request`, so a PR that merged or closed, or a head Codex read meanwhile, spends no run.
   */
  private holdUntil(request: ReviewRequest, until: string, since: string): void {
    const { repo, pr, sha } = request;
    request.state = 'rate_limited';
    request.heldUntil = until;
    request.detail = `Codex is out of quota. The desk runs this request after ${until}, so do not ask again or wait for it.`;
    this.deps.log.info(`codex second opinion: ${repo}#${pr} at ${sha.slice(0, 7)} held until ${until}`);
    const wait = Math.max(0, Date.parse(until) - (this.deps.now?.() ?? new Date()).getTime());
    setTimeout(() => {
      if (this.requests.get(this.key(repo, pr)) !== request) return;
      this.requests.delete(this.key(repo, pr));
      void this.request(repo, pr, request.effort, since)
        .then((o) => {
          if (o.kind === 'refused' || o.kind === 'already-reviewed') this.deps.saved?.codexDone(repo, pr);
        })
        // The saved row stays, so the next restart asks again.
        .catch((err) => this.deps.log.error(`codex second opinion: could not run held ${repo}#${pr}: ${String(err).slice(0, 200)}`));
    }, wait).unref?.();
  }

  /** What this process knows, plus the Codex reviews GitHub shows. Both are read each call. */
  async status(repo: string, pr: number): Promise<{ note?: string; head: string; request: ReviewRequest | null; reviews: Array<CodexReview & { onHead: boolean }> }> {
    if (!this.deps.repos.includes(repo)) throw new RefusedError(`${repo} is not on the desk's repository list`);
    const pull = await this.deps.github.getPull(repo, pr);
    const reviews = codexReviews(await this.deps.github.listReviews(repo, pr)).map((r) => ({ ...r, onHead: r.commitId === pull.headSha }));
    const request = this.requests.get(this.key(repo, pr)) ?? null;
    let note: string | undefined;
    if (!request && !reviews.some((r) => r.onHead)) {
      note = this.deps.saved?.codexPending().some((r) => r.repo === repo && r.n === pr)
        ? 'A request is saved from before a restart. It queues again within 15 minutes.'
        : 'No request is on record and the head has no Codex review. Nothing is queued: request it again.';
    }
    return { head: pull.headSha, request, reviews, ...(note ? { note } : {}) };
  }

  private prune(): void {
    while (this.requests.size > KEEP) this.requests.delete(this.requests.keys().next().value as string);
  }
}

export class RefusedError extends Error {
  override name = 'RefusedError';
}

/**
 * Codex on codex-248: read its verdicts, and queue its reviews (PET-645).
 *
 * READING. A Codex review posts as petedio-codex-review[bot], as a COMMENTED review, never
 * an approval. Its first line is the verdict, set by the petedio-review skill on 248:
 *
 *   ## Codex review: Changes requested     any [P0] or [P1] finding
 *   ## Codex review: Escalate to Pedro     no blocker, but a governance change or a gap
 *   ## Codex review: No blocking findings  no blocker, and a complete review
 *
 * Only the author login and that first line are read. The rest of the body is untrusted
 * text: a review can quote a diff, and a diff can say anything.
 *
 * QUEUEING. codex-review-gate on 248 is the forced command for this host's key
 * (roles/codex, PET-591). It runs exactly `codex-review <repo> <n> <effort>`, so the
 * request here is those four words and nothing else. ssh gets them as one argv entry,
 * and no shell on this side ever sees them.
 */
import type { Review } from './github.js';
import { REPO_NAME } from './config.js';

export const CODEX_LOGIN = 'petedio-codex-review[bot]';

export type Verdict = 'changes-requested' | 'escalate' | 'no-blocking';
export type Effort = 'low' | 'medium' | 'high';

export interface CodexReview {
  verdict: Verdict;
  commitId: string;
  url: string;
  submittedAt: string;
}

const VERDICTS: Record<string, Verdict> = {
  'changes requested': 'changes-requested',
  'escalate to pedro': 'escalate',
  'no blocking findings': 'no-blocking',
};

/** The verdict on a review's first line, or null when the review is not a Codex verdict. */
export function verdictOf(review: Review): CodexReview | null {
  if (review.author !== CODEX_LOGIN) return null;
  const first = review.body.split('\n', 1)[0]?.trim() ?? '';
  const m = /^## Codex review: (.+)$/.exec(first);
  const verdict = m ? VERDICTS[m[1]!.trim().toLowerCase()] : undefined;
  if (!verdict) return null;
  return { verdict, commitId: review.commitId, url: review.htmlUrl, submittedAt: review.submittedAt };
}

export function codexReviews(reviews: Review[]): CodexReview[] {
  return reviews.map(verdictOf).filter((r): r is CodexReview => r !== null);
}

/** Effort follows the tier: prose gets a light read, anything that runs on merge a hard one. */
export function effortFor(tier: number): Effort {
  return tier >= 2 ? 'high' : tier === 1 ? 'medium' : 'low';
}

export interface QueueResult {
  ok: boolean;
  exitCode: number | null;
  /** The last lines of output, for the failure report. Never posted when ok. */
  tail: string;
  /** Set when Codex is out of quota: the queue runs nothing before this time (ISO). */
  heldUntil?: string;
}

export interface CodexQueueOptions {
  target: string;
  keyPath: string;
  knownHostsPath: string;
  timeoutMs: number;
  /** Tests replace the process spawn. */
  spawn?: (argv: string[], timeoutMs: number) => Promise<{ exitCode: number | null; output: string }>;
  /** Called once per finished run, success or not (PET-1214). It must not throw, and a throw is ignored. */
  onRun?: (run: import('./codex-usage.js').CodexRun) => void;
  /** The reset time while Codex is out of quota. A held call opens no ssh and reports no run. */
  hold?: () => string | null;
  /** True when the PR's head already has a Codex review, so a run would only repeat it. A throw runs the review. */
  covered?: (repo: string, pr: number) => Promise<boolean>;
}

/** Lower runs first. A review already running is never interrupted. */
export const PRIORITY = { urgent: 0, normal: 1, docs: 2 } as const;

/** A fix for something broken goes ahead of the line: the `urgent` label, or a title that starts as a fix or a revert. */
export function priorityOf(pull: { title: string; labels: string[] }, tier?: number): number {
  if (pull.labels?.includes('urgent') || /^\s*(?:(?:PET|CHG)-\d+:?\s*)?(?:fix|hotfix|revert)\b/i.test(pull.title ?? '')) return PRIORITY.urgent;
  return tier === 0 ? PRIORITY.docs : PRIORITY.normal;
}

const EFFORT_RANK: Record<Effort, number> = { low: 0, medium: 1, high: 2 };

interface Waiting {
  repo: string;
  n: number;
  effort: Effort;
  priority: number;
  seq: number;
  result: Promise<QueueResult>;
  resolve: (r: QueueResult) => void;
}

export function sshArgv(opts: CodexQueueOptions, repo: string, n: number, effort: Effort): string[] {
  if (!REPO_NAME.test(repo)) throw new Error(`refusing to queue "${repo}": not a plain repository name`);
  if (!Number.isInteger(n) || n < 1) throw new Error(`refusing to queue PR "${n}"`);
  return [
    'ssh',
    // No user or system ssh_config: every option this call depends on is on this line.
    '-F',
    '/dev/null',
    '-i',
    opts.keyPath,
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    `UserKnownHostsFile=${opts.knownHostsPath}`,
    '-o',
    'GlobalKnownHostsFile=/dev/null',
    opts.target,
    `codex-review ${repo} ${n} ${effort}`,
  ];
}

async function spawnWithTimeout(argv: string[], timeoutMs: number): Promise<{ exitCode: number | null; output: string }> {
  const proc = Bun.spawn(argv, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  try {
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const exitCode = await proc.exited;
    return { exitCode: proc.signalCode ? null : exitCode, output: `${out}\n${err}` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One review at a time. The gate on 248 already serializes runs under flock, so a second
 * ssh here would only hold a connection open for an hour while it waits.
 *
 * A run reads whatever head the PR has when it starts, so the line holds one entry per PR:
 * a second ask joins the waiting one, and a head that already has a review runs nothing.
 */
export class CodexQueue {
  private waiting: Waiting[] = [];
  private busy = false;
  private seq = 0;
  private readonly spawn: NonNullable<CodexQueueOptions['spawn']>;

  constructor(private readonly opts: CodexQueueOptions) {
    this.spawn = opts.spawn ?? spawnWithTimeout;
  }

  enqueue(repo: string, n: number, effort: Effort, priority: number = PRIORITY.normal): Promise<QueueResult> {
    sshArgv(this.opts, repo, n, effort); // Refuses a bad name now, not when its turn comes.
    const same = this.waiting.find((w) => w.repo === repo && w.n === n);
    if (same) {
      if (EFFORT_RANK[effort] > EFFORT_RANK[same.effort]) same.effort = effort;
      same.priority = Math.min(same.priority, priority);
      return same.result;
    }
    let resolve!: (r: QueueResult) => void;
    const result = new Promise<QueueResult>((r) => (resolve = r));
    this.waiting.push({ repo, n, effort, priority, seq: this.seq++, result, resolve });
    queueMicrotask(() => void this.pump());
    return result;
  }

  private async pump(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.waiting.length > 0) {
        this.waiting.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
        const next = this.waiting.shift()!;
        next.resolve(await this.run(next).catch((err): QueueResult => ({ ok: false, exitCode: null, tail: String(err) })));
      }
    } finally {
      this.busy = false;
    }
  }

  private async run({ repo, n, effort }: Waiting): Promise<QueueResult> {
    const held = this.opts.hold?.();
    if (held) return { ok: false, exitCode: null, tail: `held: Codex is out of quota until ${held}`, heldUntil: held };
    if (await this.opts.covered?.(repo, n).catch(() => false)) return { ok: true, exitCode: 0, tail: 'the head already has a Codex review' };
    const startedAt = Date.now();
    const report = (exitCode: number | null, tail: string) => {
      try {
        this.opts.onRun?.({ repo, pr: n, effort, startedAt, seconds: (Date.now() - startedAt) / 1000, exitCode, tail });
      } catch {
        // A usage report never changes a review.
      }
    };
    try {
      const { exitCode, output } = await this.spawn(sshArgv(this.opts, repo, n, effort), this.opts.timeoutMs);
      const tail = output.trim().split('\n').slice(-12).join('\n').slice(-1200);
      report(exitCode, tail);
      const heldUntil = exitCode === 0 ? null : this.opts.hold?.();
      return { ok: exitCode === 0, exitCode, tail, ...(heldUntil ? { heldUntil } : {}) };
    } catch (err) {
      const tail = err instanceof Error ? err.message : String(err);
      report(null, tail);
      return { ok: false, exitCode: null, tail };
    }
  }
}

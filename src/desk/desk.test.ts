/**
 * The merge desk end to end, against a fake GitHub (PET-645): what it merges, what it asks,
 * what it says once, and what a tap can and cannot do.
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import { claudeOnHead, claudeReviewOf, HOSTED_MARK } from './claude-review.js';
import { MergeDesk, buttonId, parseButtonId, TIER2_CANARIES, type Button, type DeskDeps } from './desk.js';
import { DeskStore } from './store.js';
import { CodexGradeStore } from './codex-grades.js';
import { CodexQueue } from './codex.js';
import type { DeskSettings } from './config.js';
import type { GitHubApp, PullDetail, Review } from './github.js';

const HEAD = 'a'.repeat(40);
const NEXT = 'c'.repeat(40);
const MERGED = 'm'.repeat(40);
const REPO = 'petedio-workspace';

const settings = (over: Partial<DeskSettings> = {}): DeskSettings => ({
  mode: 'on',
  org: 'PeteDio-Labs',
  repos: [REPO],
  authors: new Set(['petedillo']),
  claudeReviewers: new Set(),
  noCiRepos: new Set(),
  reviewOnlyRepos: [],
  appId: '1',
  installationId: '2',
  privateKeyPem: '',
  pollMs: 60_000,
  statePath: ':memory:',
  classifierRepo: 'petedio-iac',
  classifierPath: 'scripts/pr-blast-radius.py',
  python: 'python3',
  codex: { target: 'codex@h', keyPath: 'k', knownHostsPath: 'kh', timeoutMs: 1000 },
  ...over,
});

const codexReview = (verdict: string, commit = HEAD, at = '2026-10-16T01:00:00Z'): Review => ({
  id: Math.random(),
  author: 'petedio-codex-review[bot]',
  commitId: commit,
  state: 'COMMENTED',
  body: `## Codex review: ${verdict}\n\nbody`,
  htmlUrl: `https://github.com/r/${commit.slice(0, 3)}/${at}`,
  submittedAt: at,
});

class FakeGitHub {
  diff = async (): Promise<string> => 'diff';
  diffAt = async (): Promise<string> => 'diff';
  enqueued: string[] = [];
  enqueueError: Error | null = null;
  enqueue = async (_repo: string, _n: number, sha: string): Promise<void> => {
    if (this.enqueueError) throw this.enqueueError;
    this.enqueued.push(sha);
    this.queued = true;
  };
  queued = false;
  inMergeQueue = async (): Promise<boolean> => this.queued;
  dequeue = async (): Promise<void> => {
    this.queued = false;
  };
  pull: PullDetail = {
    number: 5,
    title: 'Docs: tidy',
    draft: false,
    author: 'petedillo',
    headSha: HEAD,
    headRepo: `PeteDio-Labs/${REPO}`,
    baseRef: 'main',
    htmlUrl: `https://github.com/PeteDio-Labs/${REPO}/pull/5`,
    labels: [],
    state: 'open',
    merged: false,
    mergeCommitSha: null,
    mergeable: true,
    mergeableState: 'clean',
  };
  files = [{ path: 'README.md' }];
  reviews: Review[] = [codexReview('No blocking findings')];
  threads = 0;
  mergeResult: { ok: true; sha: string } | { ok: false; status: number; message: string } = { ok: true, sha: MERGED };
  comments: string[] = [];
  approvals: string[] = [];
  merges: string[] = [];
  approveError: Error | null = null;
  mergeError: Error | null = null;
  commentFailures = 0;
  commentDelayMs = 0;

  async listOpenPulls() {
    return this.pull.state === 'open' ? [this.pull] : [];
  }
  async getPull() {
    return { ...this.pull };
  }
  async listFiles() {
    return this.files;
  }
  async listReviews() {
    return this.reviews;
  }
  issueComments: { author: string; body: string; htmlUrl: string; updatedAt: string }[] = [];
  commentReads = 0;
  onCommentRead: (() => void) | null = null;
  async listComments() {
    this.commentReads++;
    this.onCommentRead?.();
    return this.issueComments;
  }
  async branchChecks(): Promise<string[] | null> {
    return ['validate'];
  }
  async requiredChecks() {
    return null;
  }
  async checks() {
    return { total: 1, passed: 1, pending: [], failed: [], skipped: [] };
  }
  async unresolvedThreads() {
    return this.threads;
  }
  commitSubjects: string[] = [];
  async recentCommitSubjects() {
    return this.commitSubjects;
  }
  async defaultBranch() {
    return 'main';
  }
  async fileText() {
    return 'stub';
  }
  async listDir() {
    return [];
  }
  async approve(_r: string, _n: number, sha: string) {
    if (this.approveError) throw this.approveError;
    this.approvals.push(sha);
  }
  async merge(_r: string, _n: number, sha: string) {
    this.merges.push(sha);
    if (this.mergeError) throw this.mergeError;
    return this.mergeResult;
  }
  async onBranch() {
    return true;
  }
  async comment(_r: string, _n: number, body: string) {
    if (this.commentDelayMs) await new Promise((r) => setTimeout(r, this.commentDelayMs));
    if (this.commentFailures > 0) {
      this.commentFailures--;
      throw new Error('HTTP 502');
    }
    this.comments.push(body);
  }
}

// Grades by path the way the real rules do for these fixtures: .tf and the canaries are
// tier 2, the rest 0. Clearing `rulesGuardDesk` plays a main that lacks the desk's rules.
let rulesGuardDesk = true;
const runPython = async (argv: string[]) => {
  const list = await Bun.file(argv[argv.indexOf('--paths-from') + 1]!).text();
  const paths = list.split('\n').filter(Boolean);
  const two = (p: string) => p.endsWith('.tf') || (rulesGuardDesk && TIER2_CANARIES.includes(p));
  const rows = paths.map((p) => ({ path: p, tier: two(p) ? 2 : 0, reason: 'fixture' }));
  return { exitCode: 0, stdout: JSON.stringify({ tier: Math.max(...rows.map((r) => r.tier)), floor_note: null, paths: rows }), stderr: '' };
};

let gh: FakeGitHub;
let dms: { content: string; buttons?: Button[] }[];
let queued: string[];
let queueOk: boolean;
let queueOutput: string;
let dmFailures: number;

function makeDesk(over: Partial<DeskSettings> = {}, store = new DeskStore(':memory:'), grades?: CodexGradeStore, extra: Partial<DeskDeps> = {}) {
  const codex = new CodexQueue({
    ...settings().codex,
    spawn: async (argv) => {
      queued.push(argv.at(-1)!);
      return queueOk ? { exitCode: 0, output: '' } : { exitCode: 255, output: queueOutput };
    },
  });
  return new MergeDesk({
    settings: settings(over),
    github: gh as unknown as GitHubApp,
    codex,
    store,
    grades,
    notifier: {
      dm: async (content, buttons) => {
        if (dmFailures > 0) {
          dmFailures--;
          throw new Error('Discord is down');
        }
        dms.push({ content, buttons });
      },
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    runPython,
    ...extra,
  });
}

async function settle(desk: MergeDesk) {
  while (desk.inflight.size) await Promise.all([...desk.inflight]);
}

beforeEach(() => {
  gh = new FakeGitHub();
  dms = [];
  queued = [];
  queueOk = true;
  queueOutput = 'ssh: no route to host';
  rulesGuardDesk = true;
  dmFailures = 0;
});

describe('tiers 0 and 1', () => {
  it('approves and merges the reviewed head, then reports once on the PR and sends no DM', async () => {
    const desk = makeDesk();
    await desk.poll();
    expect(gh.approvals).toEqual([HEAD]);
    expect(gh.merges).toEqual([HEAD]);
    expect(gh.comments.at(-1)).toContain('merged as `mmmmmmm` on `main`');
    expect(dms).toEqual([]);
    expect(desk.status()).toMatchObject({ merged: 1, lastPollPrs: 1, reposRead: 1, reposConfigured: 1, lastPollError: null });
  });

  it('counts a repo it could not list as unread, not as empty', async () => {
    const desk = makeDesk({ repos: [REPO, 'other-repo'] });
    const list = gh.listOpenPulls.bind(gh);
    gh.listOpenPulls = (async (repo?: string) => {
      if (repo === 'other-repo') throw new Error('404 Not Found');
      return list();
    }) as typeof gh.listOpenPulls;
    await desk.poll();
    expect(desk.status()).toMatchObject({ reposRead: 1, reposConfigured: 2 });
    expect(desk.status().lastPollError).toContain('other-repo');
  });

  it('merges nothing in dry-run, and says what it would have merged once', async () => {
    const desk = makeDesk({ mode: 'dry-run' });
    await desk.poll();
    await desk.poll();
    expect(gh.merges).toEqual([]);
    expect(gh.approvals).toEqual([]);
    expect(dms).toHaveLength(1);
    expect(dms[0]!.content).toContain('would merge');
  });

  it('reports a refused merge once, then waits', async () => {
    gh.mergeResult = { ok: false, status: 405, message: 'Required status check is expected' };
    const desk = makeDesk();
    await desk.poll();
    await desk.poll();
    await desk.poll();
    expect(gh.merges).toEqual([HEAD]);
    expect(gh.comments.filter((c) => c.includes('failed'))).toHaveLength(1);
    expect(dms.filter((d) => d.buttons?.length)).toEqual([]);
  });
});

describe('Claude reviews (DESK_CLAUDE_REVIEWERS)', () => {
  const claudeLine = { author: 'petedillo', body: `Claude review: No blocking findings at ${HEAD.slice(0, 12)}`, htmlUrl: 'https://github.com/c/1', updatedAt: '2026-11-15T01:00:00Z' };
  const on = { claudeReviewers: new Set(['petedillo']), authors: new Set(['petedio-cloud-threads[bot]']) };
  beforeEach(() => {
    gh.pull.author = 'petedio-cloud-threads[bot]';
    gh.reviews = [];
  });

  it('merges tier 0 on the Claude review of the head with no Codex queued, and says so in the evidence', async () => {
    gh.issueComments = [claudeLine];
    const desk = makeDesk(on);
    await desk.poll();
    expect(queued).toEqual([]);
    expect(gh.merges).toEqual([HEAD]);
    expect(gh.comments.at(-1)).toContain('Claude review: No blocking findings (https://github.com/c/1)');
  });

  it('waits and queues nothing while no Claude review names the head', async () => {
    gh.issueComments = [{ ...claudeLine, body: `Claude review: No blocking findings at ${'d'.repeat(12)}` }];
    const desk = makeDesk(on);
    await desk.poll();
    expect(queued).toEqual([]);
    expect(gh.merges).toEqual([]);
  });

  it('holds the merge when a second opinion is marked between reading the PR and approving it', async () => {
    gh.issueComments = [claudeLine];
    const store = new DeskStore(':memory:');
    gh.onCommentRead = () => store.update(REPO, 5, { secondOpinionAt: '2026-11-15T01:00:01Z' });
    const desk = makeDesk(on, store);
    await desk.poll();
    expect(gh.approvals).toEqual([]);
    expect(gh.merges).toEqual([]);
  });

  it('reads no comments and keeps the Codex gate while the setting is empty', async () => {
    gh.reviews = [];
    gh.issueComments = [claudeLine];
    const desk = makeDesk({ authors: new Set(['petedio-cloud-threads[bot]']) });
    await desk.poll();
    await settle(desk);
    expect(gh.commentReads).toBe(0);
    expect(queued).toHaveLength(1);
    expect(gh.merges).toEqual([]);
  });
});

describe('tier 2', () => {
  it('asks for a tap once per head, and the tap merges that head', async () => {
    gh.files = [{ path: 'environments/homelab/a.tf' }];
    const desk = makeDesk();
    await desk.poll();
    await desk.poll();
    expect(gh.merges).toEqual([]);
    expect(dms).toEqual([]);
    expect(gh.comments.filter((c) => c.includes('not merging'))).toHaveLength(1);
    expect(await desk.tap(buttonId('merge', REPO, 5, HEAD))).toContain('Merged as mmmmmmm');
    expect(gh.merges).toEqual([HEAD]);
  });

  it('refuses a tap after the head moved', async () => {
    gh.files = [{ path: 'environments/homelab/a.tf' }];
    const desk = makeDesk();
    await desk.poll();
    gh.pull.headSha = NEXT;
    expect(await desk.tap(buttonId('merge', REPO, 5, HEAD))).toContain('the head moved');
    expect(gh.merges).toEqual([]);
  });

  it('refuses a tap when a gate closed since the DM', async () => {
    gh.files = [{ path: 'environments/homelab/a.tf' }];
    const desk = makeDesk();
    await desk.poll();
    gh.threads = 1;
    expect(await desk.tap(buttonId('merge', REPO, 5, HEAD))).toBe('Not merged: 1 unresolved review thread.');
    expect(gh.merges).toEqual([]);
  });

  it('refuses a tap for a repository it does not watch, or a forged id', async () => {
    const desk = makeDesk();
    expect(await desk.tap(buttonId('merge', 'petedio-iac', 5, HEAD))).toContain('not on DESK_REPOS');
    expect(await desk.tap('desk:merge:x:1:short')).toContain('not one the merge desk sent');
  });
});

describe('Codex', () => {
  it('queues the head once, then merges when the review appears', async () => {
    gh.reviews = [];
    const desk = makeDesk();
    await desk.poll();
    // The fake queue "runs" Codex; make its review appear before the desk checks.
    gh.reviews = [codexReview('No blocking findings')];
    await settle(desk);
    await desk.poll();
    expect(queued).toEqual([`codex-review ${REPO} 5 low`]);
    expect(gh.merges).toEqual([HEAD]);
  });

  it('reports a failed queue once and merges nothing', async () => {
    gh.reviews = [];
    queueOk = false;
    const desk = makeDesk();
    await desk.poll();
    await settle(desk);
    await desk.poll();
    await desk.poll();
    expect(queued).toHaveLength(1);
    expect(gh.comments).toHaveLength(1);
    expect(gh.comments[0]).toContain('exit 255');
    expect(gh.merges).toEqual([]);
  });

  it('sends one DM for a quota refusal, and still comments on every head', async () => {
    gh.reviews = [];
    queueOk = false;
    queueOutput = 'OpenAI reports the limit reached: rate_limit_reached';
    const desk = makeDesk();
    await desk.poll();
    await settle(desk);
    gh.pull.headSha = 'e'.repeat(40);
    await desk.poll();
    await settle(desk);
    expect(queued).toHaveLength(2);
    expect(gh.comments).toHaveLength(2);
    expect(dms).toHaveLength(1);
    expect(dms[0]!.content).toContain('out of quota');
  });

  it('treats a run that exits 0 with no review as a failure', async () => {
    gh.reviews = [];
    const desk = makeDesk();
    await desk.poll();
    await settle(desk);
    expect(gh.comments[0]).toContain('no Codex review of aaaaaaa appeared');
  });

  it('stops after two blocking rounds, says so once, and Review again grants one more', async () => {
    gh.reviews = [
      codexReview('Changes requested', 'b'.repeat(40), '2026-10-16T01:00:00Z'),
      codexReview('Changes requested', 'd'.repeat(40), '2026-10-16T02:00:00Z'),
    ];
    const desk = makeDesk();
    await desk.poll();
    await desk.poll();
    expect(queued).toEqual([]);
    expect(gh.comments).toHaveLength(1);
    expect(gh.comments[0]).toContain('stopped after 2 blocking Codex rounds');
    const again = dms[0]!.buttons![0]!.customId;
    expect(parseButtonId(again)?.action).toBe('again');
    expect(await desk.tap(again)).toBe('Queued one more Codex round.');
    await settle(desk);
    expect(queued).toHaveLength(1);
  });
});

describe('review fixes (Codex round 1)', () => {
  it('treats every PR as tier 2 while the rules on main do not guard the desk', async () => {
    rulesGuardDesk = false;
    const desk = makeDesk();
    await desk.poll();
    expect(gh.merges).toEqual([]);
    expect(dms).toEqual([]);
    expect(gh.comments[0]).toContain('tier 2');
    expect(gh.comments[0]).toContain('grade scripts/pr-blast-radius.py tier 0');
  });

  it('queues the blocked head again on Review again, without waiting for a push', async () => {
    gh.reviews = [
      codexReview('Changes requested', 'b'.repeat(40), '2026-01-01T01:00:00Z'),
      codexReview('Changes requested', HEAD, '2026-01-01T02:00:00Z'),
    ];
    const desk = makeDesk();
    await desk.poll();
    expect(gh.comments[0]).toContain('stopped after 2 blocking Codex rounds');
    expect(await desk.tap(dms[0]!.buttons![0]!.customId)).toBe('Queued one more Codex round.');
    await settle(desk);
    expect(queued).toEqual([`codex-review ${REPO} 5 low`]);
  });

  it('records fallback merges in the ledger and flags a revert that names the PR', async () => {
    const store = new DeskStore(':memory:');
    store.ledgerJudge({ repo: REPO, pr: 5, sha: HEAD, tier: 1, by: 'qwen', verdict: 'clean' });
    store.ledgerMerged({ repo: REPO, pr: 5, sha: HEAD, tier: 1, by: 'qwen', mergedSha: MERGED });
    store.ledgerMerged({ repo: REPO, pr: 6, sha: NEXT, tier: 0, by: 'ci', mergedSha: MERGED });
    const desk = makeDesk({}, store);
    gh.commitSubjects = ['fix a thing (#9)', 'Revert "change the desk (#5)"'];
    expect(await desk.checkLedgerOutcomes()).toEqual({ checked: 2, reverted: 1, read: 2 });
    expect(desk.qwenLedger()).toMatchObject({ judged: 1, clean: 1, mergedByQwen: 1, mergedByCiOnly: 1, reverted: 1 });
    // A checked row is not checked again, and a head with no ledger row changes nothing.
    expect((await desk.checkLedgerOutcomes()).checked).toBe(1);
  });

  it('grades a Qwen verdict when Codex reviews the same head, once, and stores no review text', async () => {
    const store = new DeskStore(':memory:');
    store.ledgerJudge({ repo: REPO, pr: 5, sha: HEAD, tier: 1, by: 'qwen', verdict: 'clean' });
    const grades = new CodexGradeStore(':memory:');
    gh.reviews = [codexReview('Changes requested')];
    const desk = makeDesk({}, store, grades);
    await desk.poll();
    await desk.poll();
    expect(desk.codexGrades()).toMatchObject({ graded: 1, agree: 0, disagree: 1, missed: 1 });
  });

  it('grades against the latest Codex review of a head', async () => {
    const store = new DeskStore(':memory:');
    store.ledgerJudge({ repo: REPO, pr: 5, sha: HEAD, tier: 1, by: 'qwen', verdict: 'clean' });
    const grades = new CodexGradeStore(':memory:');
    gh.reviews = [
      codexReview('Changes requested', HEAD, '2026-10-16T01:00:00Z'),
      codexReview('No blocking findings', HEAD, '2026-10-16T02:00:00Z'),
    ];
    const desk = makeDesk({}, store, grades);
    await desk.poll();
    expect(desk.codexGrades()).toMatchObject({ graded: 1, agree: 1, disagree: 0 });
  });

  it('grades nothing when no grade store is set', async () => {
    const store = new DeskStore(':memory:');
    store.ledgerJudge({ repo: REPO, pr: 5, sha: HEAD, tier: 1, by: 'qwen', verdict: 'clean' });
    const desk = makeDesk({}, store);
    await desk.poll();
    expect(desk.codexGrades()).toBeNull();
  });

  it('queues again after a restart interrupted the queue, without a report', async () => {
    gh.reviews = [];
    const store = new DeskStore(':memory:');
    store.update(REPO, 5, { queuedSha: HEAD, queueRunning: true, queueTries: 1, queuedAt: '2026-01-01T00:00:00Z' });
    const desk = makeDesk({}, store);
    await desk.recoverOrphans();
    // The fallback clock restarts, so a long Codex run cut off by the restart is not read as Codex being out.
    expect(Date.now() - Date.parse(store.get(REPO, 5).queuedAt!)).toBeLessThan(10_000);
    expect(gh.comments).toEqual([]);
    expect(dms).toEqual([]);
    await desk.poll();
    await settle(desk);
    expect(queued).toHaveLength(1);
    expect(store.get(REPO, 5).queueTries).toBe(2);
  });

  it('reports a queue the last process left running after three calls, and Review again queues it', async () => {
    gh.reviews = [];
    const store = new DeskStore(':memory:');
    store.update(REPO, 5, { queuedSha: HEAD, queueRunning: true, queueTries: 3 });
    const desk = makeDesk({}, store);
    await desk.recoverOrphans();
    expect(gh.comments[0]).toContain('Reflex restarted while it ran');
    const again = dms[0]!.buttons![0]!.customId;
    expect(parseButtonId(again)?.action).toBe('again');
    await desk.poll();
    expect(queued).toEqual([]);
    expect(await desk.tap(again)).toBe('Queued one more Codex round.');
    await settle(desk);
    expect(queued).toHaveLength(1);
  });

  it('reports a thrown approval once, then waits', async () => {
    gh.approveError = new Error('HTTP 422 reading approval');
    const desk = makeDesk();
    await desk.poll();
    await desk.poll();
    await desk.poll();
    expect(gh.merges).toEqual([]);
    expect(gh.comments.filter((c) => c.includes('approval was refused'))).toHaveLength(1);
    expect(dms.filter((d) => d.buttons?.length)).toEqual([]);
  });

  it('reads the PR back when the merge request throws, and counts a merge that landed', async () => {
    gh.mergeError = new Error('timed out');
    gh.getPull = async () => (gh.merges.length ? { ...gh.pull, state: 'closed', merged: true, mergeCommitSha: MERGED } : { ...gh.pull });
    const desk = makeDesk();
    await desk.poll();
    expect(gh.comments.at(-1)).toContain('merged as `mmmmmmm`');
    expect(desk.status().merged).toBe(1);
  });

  it('calls a thrown merge failed when the PR did not merge', async () => {
    gh.mergeError = new Error('timed out');
    const desk = makeDesk();
    await desk.poll();
    expect(gh.comments.at(-1)).toContain('the PR is not merged');
    expect(desk.status().merged).toBe(0);
  });

  it('retries a merge report that failed, after the PR closed, without merging again', async () => {
    gh.commentFailures = 1;
    const desk = makeDesk();
    await desk.poll();
    expect(gh.merges).toEqual([HEAD]);
    expect(gh.comments).toEqual([]);
    gh.pull.state = 'closed';
    gh.pull.merged = true;
    await desk.poll();
    expect(gh.comments).toHaveLength(1);
    expect(gh.comments[0]).toContain('merged as `mmmmmmm`');
    expect(dms).toEqual([]);
    await desk.poll();
    expect(gh.comments).toHaveLength(1);
    expect(gh.merges).toEqual([HEAD]);
  });
});

describe('review fixes (Codex round 2)', () => {
  it("leaves a newer head's queue alone when an older head's job finishes", async () => {
    gh.reviews = [];
    const store = new DeskStore(':memory:');
    const desk = makeDesk({}, store);
    await desk.poll();
    // A push queued the next head while the first job still ran.
    store.update(REPO, 5, { queuedSha: NEXT, queueRunning: true, queueTries: 3 });
    await settle(desk);
    expect(store.get(REPO, 5)).toMatchObject({ queuedSha: NEXT, queueRunning: true });
    expect(gh.comments).toEqual([]);
    // So a restart now reports the newer head's job instead of waiting on it forever.
    await makeDesk({}, store).recoverOrphans();
    expect(gh.comments[0]).toContain('`ccccccc` failed (Reflex restarted while it ran)');
  });

  it('calls a re-review that posts nothing a failure, even with an old verdict on the head', async () => {
    gh.reviews = [
      codexReview('Changes requested', 'b'.repeat(40), '2026-01-01T01:00:00Z'),
      codexReview('Changes requested', HEAD, '2026-01-01T02:00:00Z'),
    ];
    const desk = makeDesk();
    await desk.poll();
    expect(await desk.tap(dms[0]!.buttons![0]!.customId)).toBe('Queued one more Codex round.');
    await settle(desk);
    expect(gh.comments.at(-1)).toContain('no Codex review of aaaaaaa appeared');
  });

  it('keeps a failed queue report, button and all, until the DM lands', async () => {
    gh.reviews = [];
    queueOk = false;
    dmFailures = 1;
    const desk = makeDesk();
    await desk.poll();
    await settle(desk);
    expect(gh.comments).toHaveLength(1);
    expect(dms).toEqual([]);
    await desk.poll();
    expect(dms).toHaveLength(1);
    expect(parseButtonId(dms[0]!.buttons![0]!.customId)?.action).toBe('again');
    await desk.poll();
    expect(dms).toHaveLength(1);
    expect(gh.comments).toHaveLength(1);
  });

  it('retries a failed-merge comment on the next poll', async () => {
    gh.mergeResult = { ok: false, status: 405, message: 'Required status check is expected' };
    gh.commentFailures = 1;
    const desk = makeDesk();
    await desk.poll();
    expect(gh.comments).toEqual([]);
    await desk.poll();
    expect(gh.comments.filter((c) => c.includes('failed: HTTP 405'))).toHaveLength(1);
  });
});

describe('review fixes (Codex round 3)', () => {
  it('sends a saved report once when two deliveries for one PR overlap', async () => {
    const store = new DeskStore(':memory:');
    store.update(REPO, 5, { outbox: [{ id: 'x', comment: 'Merge desk: report', dm: 'report' }] });
    gh.commentDelayMs = 50;
    const desk = makeDesk({}, store);
    // A queue result's report and a poll's retry of the saved outbox, at the same moment.
    await Promise.all([desk['deliver'](REPO, 5), desk.poll()]);
    expect(gh.comments.filter((c) => c === 'Merge desk: report')).toHaveLength(1);
    expect(dms.filter((d) => d.content === 'report')).toHaveLength(1);
    expect(store.get(REPO, 5).outbox).toBeUndefined();
  });

  it('posts the stop comment once while its DM keeps failing, then sends the DM', async () => {
    gh.reviews = [
      codexReview('Changes requested', 'b'.repeat(40), '2026-01-01T01:00:00Z'),
      codexReview('Changes requested', 'd'.repeat(40), '2026-01-01T02:00:00Z'),
    ];
    dmFailures = 2;
    const desk = makeDesk();
    await desk.poll();
    await desk.poll();
    expect(gh.comments.filter((c) => c.includes('stopped after 2'))).toHaveLength(1);
    expect(dms).toEqual([]);
    await desk.poll();
    expect(gh.comments.filter((c) => c.includes('stopped after 2'))).toHaveLength(1);
    expect(dms).toHaveLength(1);
    expect(parseButtonId(dms[0]!.buttons![0]!.customId)?.action).toBe('again');
  });
});

describe('review-only repos (CHG-0024)', () => {
  const RO = 'reflex';
  /** A PR in the review-only repo whose paths the fixture grades tier 2 (.tf) or tier 0 (anything else). */
  function setupRo(files: { path: string }[]) {
    gh.files = files;
    gh.pull = { ...gh.pull, headRepo: `PeteDio-Labs/${RO}` };
    const asked: string[] = [];
    const desk = makeDesk({ repos: [], reviewOnlyRepos: [RO] }, new DeskStore(':memory:'), undefined, {
      reviewOnly: { repos: [RO], request: async (repo, pr, effort) => (asked.push(`${repo}#${pr} ${effort}`), { kind: 'queued' }) },
    });
    return { desk, asked };
  }

  it('asks Codex on high for a tier 2 PR with no thread asking', async () => {
    const { desk, asked } = setupRo([{ path: 'main.tf' }]);
    await desk.poll();
    expect(asked).toEqual([`${RO}#5 high`]);
    // The desk only asks. It approves and merges nothing in a review-only repo.
    expect(gh.approvals).toEqual([]);
    expect(gh.merges).toEqual([]);
  });

  it('leaves a tier 0 PR alone', async () => {
    const { desk, asked } = setupRo([{ path: 'README.md' }]);
    await desk.poll();
    expect(asked).toEqual([]);
  });

  it('asks once per head per three hours, not every poll', async () => {
    const { desk, asked } = setupRo([{ path: 'main.tf' }]);
    await desk.poll();
    await desk.poll();
    await desk.poll();
    expect(asked).toHaveLength(1);
  });

  it('never asks for a stranger, a fork or a draft', async () => {
    const { desk, asked } = setupRo([{ path: 'main.tf' }]);
    gh.pull = { ...gh.pull, author: 'stranger' };
    await desk.poll();
    gh.pull = { ...gh.pull, author: 'petedillo', headRepo: 'stranger/reflex', headSha: NEXT };
    await desk.poll();
    gh.pull = { ...gh.pull, headRepo: 'PeteDio-Labs/reflex', draft: true, headSha: MERGED };
    await desk.poll();
    expect(asked).toEqual([]);
    gh.pull = { ...gh.pull, draft: false, headSha: 'd'.repeat(40) };
    await desk.poll();
    expect(asked).toEqual([`${RO}#5 high`]);
  });

  it('backs off a head whose request threw, instead of retrying every poll', async () => {
    gh.files = [{ path: 'main.tf' }];
    gh.pull = { ...gh.pull, headRepo: `PeteDio-Labs/${RO}` };
    let calls = 0;
    const desk = makeDesk({ repos: [], reviewOnlyRepos: [RO] }, new DeskStore(':memory:'), undefined, {
      reviewOnly: { repos: [RO], request: async () => { calls++; throw new Error('GitHub 502'); } },
    });
    await desk.poll();
    await desk.poll();
    expect(calls).toBe(1);
  });

  it('asks again for a new head', async () => {
    const { desk, asked } = setupRo([{ path: 'main.tf' }]);
    await desk.poll();
    gh.pull = { ...gh.pull, headSha: NEXT };
    await desk.poll();
    expect(asked).toHaveLength(2);
  });

  it('a review-only repo the App cannot read is logged, not a desk poll error', async () => {
    const warns: string[] = [];
    gh.files = [{ path: 'main.tf' }];
    const desk = makeDesk({ repos: [], reviewOnlyRepos: [RO] }, new DeskStore(':memory:'), undefined, {
      reviewOnly: { repos: [RO], request: async () => ({ kind: 'queued' }) },
      log: { info: () => {}, warn: (m: string) => warns.push(m), error: () => {} },
    });
    gh.listOpenPulls = (async () => {
      throw new Error('HTTP 404');
    }) as never;
    await desk.poll();
    expect(desk.status().lastPollError).toBeNull();
    expect(desk.reviewOnlyUnread).toEqual([RO]);
    expect(warns.some((w) => w.includes('cannot read open PRs of review-only repo reflex'))).toBe(true);
  });

  it('asks nothing while the budget is 0, and one head at a time as a probe', async () => {
    gh.files = [{ path: 'main.tf' }];
    gh.pull = { ...gh.pull, headRepo: `PeteDio-Labs/${RO}` };
    const asked: string[] = [];
    let budget = 0;
    const desk = makeDesk({ repos: [], reviewOnlyRepos: [RO] }, new DeskStore(':memory:'), undefined, {
      reviewOnly: { repos: [RO], request: async (repo, pr) => (asked.push(`${repo}#${pr}`), { kind: 'queued' }), budget: () => budget },
    });
    await desk.poll();
    expect(asked).toEqual([]);
    budget = 1;
    await desk.poll();
    expect(asked).toEqual([`${RO}#5`]);
  });

  it('is off with no reviewOnly dependency', async () => {
    gh.files = [{ path: 'main.tf' }];
    const desk = makeDesk({ repos: [], reviewOnlyRepos: [RO] });
    await desk.poll();
    expect(desk.reviewOnlyUnread).toEqual([]);
  });
});

describe('Claude lines in the review ledger (PET-1237)', () => {
  const on = { claudeReviewers: new Set(['petedillo']), authors: new Set(['petedio-cloud-threads[bot]']) };
  const line = (words: string) => ({ author: 'petedillo', body: `Claude review: ${words} at ${HEAD.slice(0, 12)}`, htmlUrl: 'https://github.com/c/1', updatedAt: '2026-11-15T01:00:00Z' });

  it('records a line on the head once, and again when the word changes', async () => {
    const records: { by: string; verdict?: string; requestedBy?: string }[] = [];
    let lands = false;
    gh.pull.author = 'petedio-cloud-threads[bot]';
    gh.reviews = [];
    gh.issueComments = [line('Changes requested')];
    const desk = makeDesk(on, new DeskStore(':memory:'), undefined, { ledger: { record: async (r) => (records.push(r), lands) } });
    const run = async () => {
      await desk.evaluate(REPO, 5);
      await settle(desk);
    };
    await run(); // the write does not land, so the next pass tries again
    lands = true;
    await run();
    await run();
    expect(records.map((r) => r.verdict)).toEqual(['changes-requested', 'changes-requested']);
    expect(records[0]).toMatchObject({ by: 'claude', requestedBy: 'desk-seen' });
  });
});

describe('record-only Qwen pass (CHG-0027)', () => {
  it('records each new head once and changes no decision', async () => {
    const store = new DeskStore(':memory:');
    const records: unknown[] = [];
    let asked = 0;
    gh.reviews = [];
    const desk = makeDesk({ qwenShadow: true }, store, undefined, {
      shadowReviewer: { review: async () => (asked++, 'block') },
      ledger: { record: async (r) => (records.push(r), true) },
    });
    const first = await desk.evaluate(REPO, 5);
    await settle(desk);
    await desk.evaluate(REPO, 5);
    await settle(desk);
    expect(asked).toBe(1);
    expect(first.kind).toBe('queue');
    expect(records).toEqual([expect.objectContaining({ by: 'qwen', sha: HEAD, verdict: 'changes-requested', requestedBy: 'desk-shadow' })]);
    expect(store.get(REPO, 5).qwen).toBeUndefined();
    expect(store.ledgerForPr(REPO, 5)).toHaveLength(1);
    expect(desk.qwenLedger().judged).toBe(0);
    expect(gh.merges).toEqual([]);
    expect(gh.comments.filter((c) => c.includes('Qwen'))).toEqual([]);
  });

  it('is off unless asked for', async () => {
    let asked = 0;
    const desk = makeDesk({}, new DeskStore(':memory:'), undefined, { shadowReviewer: { review: async () => (asked++, 'clean') } });
    await desk.poll();
    await settle(desk);
    expect(asked).toBe(0);
  });
});

describe('hosted tier 1 review (CHG-0027)', () => {
  const scriptsAreTier1: DeskDeps['runPython'] = async (argv) => {
    const paths = (await Bun.file(argv[argv.indexOf('--paths-from') + 1]!).text()).split('\n').filter(Boolean);
    const rows = paths.map((p) => ({ path: p, tier: p.endsWith('.tf') || TIER2_CANARIES.includes(p) ? 2 : p.startsWith('scripts/') ? 1 : 0, reason: 'fixture' }));
    return { exitCode: 0, stdout: JSON.stringify({ tier: Math.max(...rows.map((r) => r.tier)), floor_note: null, paths: rows }), stderr: '' };
  };
  const on = { hostedReview: { provider: 'haiku' as const, dailyMax: 5, afterMs: 0 }, claudeReviewers: new Set(['desk[bot]']) };
  const answer = (verdict: 'clean' | 'block' | 'unreadable', findings = '') => ({ provider: 'haiku' as const, review: async () => ({ verdict, findings, costUsd: 0.0012 }) });
  const tier1 = () => {
    gh.files = [{ path: 'scripts/x.sh' }];
    gh.reviews = [];
  };

  it('posts the line once with the cost, and quotes the findings safely', async () => {
    tier1();
    const desk = makeDesk(on, new DeskStore(':memory:'), undefined, { hosted: answer('block', '@petedillo ``` x.sh:1'), runPython: scriptsAreTier1 });
    await desk.evaluate(REPO, 5);
    await settle(desk);
    await desk.evaluate(REPO, 5);
    await settle(desk);
    const posted = gh.comments.filter((c) => c.startsWith('Claude review:'));
    expect(posted).toHaveLength(1);
    expect(posted[0]!.split('\n')[0]).toBe(`Claude review: Changes requested at ${HEAD.slice(0, 12)}`);
    expect(posted[0]).toContain('$0.0012');
    expect(posted[0]).not.toContain('@petedillo');
    expect(gh.merges).toEqual([]);
  });

  it('posts nothing for an unreadable answer, a tier 2 PR, or when off', async () => {
    tier1();
    for (const [over, verdict, path] of [
      [on, 'unreadable', 'scripts/x.sh'],
      [on, 'clean', 'main.tf'],
      [{}, 'clean', 'scripts/x.sh'],
    ] as const) {
      gh.files = [{ path }];
      const desk = makeDesk(over, new DeskStore(':memory:'), undefined, { hosted: answer(verdict), runPython: scriptsAreTier1 });
      await desk.evaluate(REPO, 5);
      await settle(desk);
    }
    expect(gh.comments.filter((c) => c.startsWith('Claude review:'))).toEqual([]);
  });

  it('stays out after a block, and waits for another reviewer first', async () => {
    tier1();
    let asked = 0;
    const hosted = { provider: 'haiku' as const, review: async () => (asked++, { verdict: 'clean' as const, findings: '', costUsd: null }) };
    const waiting = makeDesk({ ...on, hostedReview: { provider: 'haiku', dailyMax: 5, afterMs: 60_000 } }, new DeskStore(':memory:'), undefined, { hosted, runPython: scriptsAreTier1 });
    await waiting.evaluate(REPO, 5);
    await settle(waiting);
    gh.comments.push(`Claude review: Changes requested at ${NEXT.slice(0, 12)}`);
    const blocked = makeDesk({ ...on, claudeReviewers: new Set(['reviewer']) }, new DeskStore(':memory:'), undefined, { hosted, runPython: scriptsAreTier1 });
    gh.reviews = [{ ...codexReview('No blocking findings'), author: 'reviewer', body: `Claude review: Changes requested at ${NEXT.slice(0, 12)}` }];
    await blocked.evaluate(REPO, 5);
    await settle(blocked);
    expect(asked).toBe(0);
  });
});

describe('a hosted line never outranks another review', () => {
  it('prefers the other reviewer on the same head', () => {
    const allowed = new Set(['a', 'desk']);
    const head = `${HEAD.slice(0, 12)}`;
    const human = claudeReviewOf('a', `Claude review: Changes requested at ${head}`, 'u1', '2026-10-16T01:00:00Z', allowed)!;
    const bot = claudeReviewOf('desk', `Claude review: No blocking findings at ${head}\n${HOSTED_MARK}`, 'u2', '2026-10-16T02:00:00Z', allowed)!;
    expect(claudeOnHead([bot, human], HEAD, 'author')?.url).toBe('u1');
  });
});

describe('repos that wait for a person to approve (2026-12-26)', () => {
  const iac = 'petedio-iac';
  const desk = (store = new DeskStore(':memory:')) => {
    gh.pull = { ...gh.pull, headRepo: `PeteDio-Labs/${iac}` };
    return makeDesk({ repos: [iac] }, store);
  };
  const approval = (state: string, commitId = HEAD, at = '2026-10-16T03:00:00Z', author = 'petedillo'): Review => ({ ...codexReview('No blocking findings', commitId, at), author, state, body: '' });

  it('neither approves nor merges without one, and says so once', async () => {
    const d = desk();
    await d.evaluate(iac, 5);
    await d.evaluate(iac, 5);
    expect(gh.approvals).toEqual([]);
    expect(gh.merges).toEqual([]);
    expect(gh.comments.filter((c) => c.includes('does not approve or merge'))).toHaveLength(1);
  });

  it('merges an approved head without approving it itself', async () => {
    gh.reviews = [codexReview('No blocking findings'), approval('APPROVED')];
    await desk().evaluate(iac, 5);
    expect(gh.approvals).toEqual([]);
    expect(gh.merges).toEqual([HEAD]);
  });

  it('takes a queued head out when the approval is taken back', async () => {
    gh.pull = { ...gh.pull, headRepo: `PeteDio-Labs/${iac}` };
    gh.reviews = [codexReview('No blocking findings'), approval('APPROVED')];
    const q = makeDesk({ repos: [iac], queueRepos: new Set([iac]) });
    await q.poll();
    expect(gh.queued).toBe(true);
    gh.reviews = [codexReview('No blocking findings'), approval('DISMISSED')];
    await q.poll();
    expect(gh.queued).toBe(false);
  });

  it('counts no approval of an older head, from another login, or taken back', async () => {
    for (const reviews of [
      [approval('APPROVED', NEXT)],
      [approval('APPROVED', HEAD, '2026-10-16T03:00:00Z', 'pete-bot-merge-desk[bot]')],
      [approval('APPROVED'), approval('CHANGES_REQUESTED', HEAD, '2026-10-16T04:00:00Z')],
      [approval('DISMISSED')],
    ]) {
      gh.reviews = [codexReview('No blocking findings'), ...reviews];
      await desk().evaluate(iac, 5);
      expect(gh.merges).toEqual([]);
    }
  });
});

describe('merge queue repos (CHG-0027)', () => {
  it('adds a PR to the queue once instead of merging it', async () => {
    const desk = makeDesk({ queueRepos: new Set([REPO]) });
    await desk.evaluate(REPO, 5);
    await desk.evaluate(REPO, 5);
    expect(gh.enqueued).toEqual([HEAD]);
    expect(gh.merges).toEqual([]);
    expect(gh.comments.filter((c) => c.includes('merge queue'))).toHaveLength(1);
  });

  it('takes a held PR out of the queue, and records a queued merge', async () => {
    const desk = makeDesk({ queueRepos: new Set([REPO]) });
    await desk.poll();
    expect(gh.queued).toBe(true);
    gh.pull = { ...gh.pull, labels: ['merge-desk/hold'] };
    await desk.poll();
    expect(gh.queued).toBe(false);
    expect(gh.comments.join()).toContain('out of the merge queue');
    gh.pull = { ...gh.pull, labels: [] };
    await desk.poll();
    gh.pull = { ...gh.pull, merged: true, state: 'closed', mergeCommitSha: MERGED };
    await desk.poll();
    expect(gh.comments.join()).toContain('the queue merged');
    expect(gh.merges).toEqual([]);
  });

  it('takes a head out when a Codex second opinion is asked for after it was queued', async () => {
    gh.reviews = [{ ...codexReview('No blocking findings'), author: 'reviewer', body: `Claude review: No blocking findings at ${HEAD.slice(0, 12)}` }];
    const store = new DeskStore(':memory:');
    const desk = makeDesk({ queueRepos: new Set([REPO]), claudeReviewers: new Set(['reviewer']) }, store, undefined, {
      runPython: async (argv) => {
        const paths = (await Bun.file(argv[argv.indexOf('--paths-from') + 1]!).text()).split('\n').filter(Boolean);
        const rows = paths.map((q) => ({ path: q, tier: TIER2_CANARIES.includes(q) ? 2 : 1, reason: 'fixture' }));
        return { exitCode: 0, stdout: JSON.stringify({ tier: Math.max(...rows.map((r) => r.tier)), floor_note: null, paths: rows }), stderr: '' };
      },
    });
    await desk.poll();
    expect(gh.queued).toBe(true);
    store.update(REPO, 5, { secondOpinionAt: new Date().toISOString() });
    await desk.poll();
    expect(gh.queued).toBe(false);
    expect(gh.enqueued).toHaveLength(1);
  });

  it('says once when the queue drops a head, and does not add it again', async () => {
    const desk = makeDesk({ queueRepos: new Set([REPO]) });
    await desk.poll();
    gh.queued = false;
    await desk.poll();
    await desk.poll();
    expect(gh.enqueued).toEqual([HEAD]);
    expect(gh.comments.filter((c) => c.includes('queue dropped'))).toHaveLength(1);
  });

  it('merges nothing when the queue refuses', async () => {
    gh.enqueueError = new Error('Resource not accessible by integration');
    const desk = makeDesk({ queueRepos: new Set([REPO]) });
    await desk.evaluate(REPO, 5);
    expect(gh.merges).toEqual([]);
    expect(gh.comments[0]).toContain('not accessible');
  });
});

describe('queue requests (PET-1289)', () => {
  const OUT = { queuedSha: HEAD, queueFailedSha: HEAD, queueFailedAt: new Date().toISOString(), queueHeldUntil: new Date(Date.now() + 3_600_000).toISOString() };
  const comment = (body: string, at = '2026-10-16T02:00:00Z') => ({ author: 'bot', body, htmlUrl: `https://github.com/c/${at}`, updatedAt: at });
  const ask = comment(`Merge desk: queue at ${HEAD}\nAsked by: chat-0004`);
  const review = comment(`Claude review: No blocking findings at ${HEAD.slice(0, 12)}`, '2026-10-16T01:00:00Z');
  const tier2 = () => {
    gh.files = [{ path: 'main.tf' }];
    gh.reviews = [];
    gh.requiredChecks = async () => ['validate'] as never;
    gh.checks = async () => ({ total: 1, passed: 1, pending: [], failed: [], skipped: [], passedNames: ['validate'] });
    gh.issueComments = [{ ...review, author: 'reviewer' }, ask];
  };
  const deskWith = (store: DeskStore, over: Partial<DeskSettings> = {}) =>
    makeDesk({ queueRepos: new Set([REPO]), queueRequesters: new Set(['bot']), claudeReviewers: new Set(['reviewer']), ...over }, store);

  it('adds a tier 2 head on a stand-in review while Codex is out, once, and keeps it there', async () => {
    tier2();
    const store = new DeskStore(':memory:');
    store.update(REPO, 5, OUT);
    const desk = deskWith(store);
    await desk.poll();
    await desk.poll();
    expect(gh.enqueued).toEqual([HEAD]);
    expect(gh.queued).toBe(true);
    expect(gh.merges).toEqual([]);
    expect(gh.comments.filter((c) => c.includes('asked for by bot (chat-0004)'))).toHaveLength(1);
  });

  it('takes a requested head out when its review turns to changes requested', async () => {
    tier2();
    const store = new DeskStore(':memory:');
    store.update(REPO, 5, OUT);
    const desk = deskWith(store);
    await desk.poll();
    gh.issueComments = [{ ...review, author: 'reviewer', body: `Claude review: Changes requested at ${HEAD.slice(0, 12)}` }, ask];
    await desk.poll();
    expect(gh.queued).toBe(false);
  });

  it('takes a requested head out for a second opinion asked for after the add', async () => {
    tier2();
    const store = new DeskStore(':memory:');
    store.update(REPO, 5, OUT);
    const desk = deskWith(store);
    await desk.poll();
    store.update(REPO, 5, { secondOpinionAt: new Date().toISOString() });
    await desk.poll();
    expect(gh.queued).toBe(false);
  });

  it('answers a new request for a head the queue dropped', async () => {
    tier2();
    const store = new DeskStore(':memory:');
    store.update(REPO, 5, OUT);
    const desk = deskWith(store);
    await desk.poll();
    gh.queued = false;
    await desk.poll();
    gh.issueComments = [...gh.issueComments, comment(`Merge desk: queue at ${HEAD}`, '2026-10-16T03:00:00Z')];
    await desk.poll();
    expect(gh.enqueued).toEqual([HEAD]);
    expect(gh.comments.join()).toContain('the queue dropped this head; push again');
  });

  it('says why once when it refuses', async () => {
    tier2();
    const desk = deskWith(new DeskStore(':memory:'));
    queueOk = false;
    await desk.evaluate(REPO, 5);
    await desk.evaluate(REPO, 5);
    expect(gh.enqueued).toEqual([]);
    expect(gh.comments.filter((c) => c.includes('not queueing'))).toHaveLength(1);
  });

  it('reads no request with an empty list, with no queue on the repo, or in a dry run', async () => {
    for (const over of [{ queueRequesters: new Set<string>() }, { queueRepos: new Set<string>() }, { mode: 'dry-run' as const }]) {
      tier2();
      const store = new DeskStore(':memory:');
      store.update(REPO, 5, OUT);
      await deskWith(store, over).evaluate(REPO, 5);
      expect(gh.enqueued).toEqual([]);
      expect(gh.merges).toEqual([]);
      expect(gh.comments.filter((c) => c.includes('queueing'))).toEqual([]);
    }
  });
});

it('reads the hosted mark only on the second line', () => {
  const allowed = new Set(['a']);
  const quoted = claudeReviewOf('a', `Claude review: Changes requested at ${HEAD.slice(0, 12)}\nThe desk writes ${HOSTED_MARK} in its comment.`, 'u', '2026-10-16T01:00:00Z', allowed)!;
  expect(quoted.hosted).toBeUndefined();
});

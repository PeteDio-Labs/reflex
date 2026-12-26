/**
 * A request to put one named PR in the merge queue at a pinned head (PET-1289). A thread cannot
 * enqueue (GitHub has it in GraphQL only), so it posts a PR comment whose first line is, exactly:
 *
 *   Merge desk: queue at <40-character head sha>
 *
 * and, on the second line, `Asked by: <chat>`. The desk reads the author login, those two lines
 * and nothing else.
 *
 * ⚠ As with a Claude review line, the login is an ATTESTATION: every thread posts under the same
 * connector identity, and `Asked by` is what the thread says about itself. The desk cannot tell
 * chats apart, so the requester list is a convention, not a control, as with a merge by REST.
 *
 * ⚠ For the same reason the "not the PR author" rule of `claudeOnHead` does not apply here
 * (`standingReview`): threads open PRs and post reviews under one login.
 *
 * The desk adds the head only when `requestRefusal` finds every gate passed, on facts it read
 * from GitHub and its own record of Codex.
 */
import { claudeOnHead, type ClaudeReview, type PullComment } from './claude-review.js';
import { blockingRounds, checkGate, HOLD_LABEL, MAX_ROUNDS, type Facts } from './decide.js';

export interface QueueRequest {
  sha: string;
  author: string;
  /** What the second line claims, cut to a safe set of characters. */
  askedBy: string;
  url: string;
  /** The comment and its last edit, so each one is answered once. */
  id: string;
}

const HEADER = /^Merge desk: queue at ([0-9a-f]{40})\s*$/;

/** The newest request by a listed login, or null. An empty list reads nothing. */
export function queueRequestOf(comments: PullComment[], allowed: ReadonlySet<string>): QueueRequest | null {
  const found = comments
    .filter((c) => allowed.has(c.author.toLowerCase()) && HEADER.test(c.body.split('\n', 1)[0]!.trim()))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  if (!found) return null;
  const [first, second] = found.body.split('\n');
  const askedBy = /^Asked by: ([\w .-]{1,40})$/.exec(second?.trim() ?? '')?.[1] ?? 'not said';
  return { sha: HEADER.exec(first!.trim())![1]!, author: found.author, askedBy, url: found.htmlUrl, id: `${found.htmlUrl}@${found.updatedAt}` };
}

export type RequestVerdict =
  | { kind: 'add'; by: 'codex' | 'claude' }
  /** Not knowable yet: the desk answers on a later poll. */
  | { kind: 'retry'; why: string }
  | { kind: 'refuse'; why: string };

/** The Claude review of the head for a requested entry, whoever wrote the PR. */
export function standingReview(all: ClaudeReview[], sha: string): ClaudeReview | null {
  return claudeOnHead(all, sha, '');
}

/** Today's merge gate, applied to a requested head. Anything it cannot read is a refusal. */
export function requestRefusal(f: Facts, sha: string): RequestVerdict {
  const { pull, memory } = f;
  const refuse = (why: string): RequestVerdict => ({ kind: 'refuse', why });
  if (pull.state !== 'open' || pull.merged) return refuse('the PR is not open');
  if (pull.draft) return refuse('the PR is a draft');
  if (pull.headRepo.toLowerCase() !== f.repoFullName.toLowerCase()) return refuse('the PR comes from a fork');
  if (!f.authors.has(pull.author.toLowerCase())) return refuse(`author ${pull.author} is not on DESK_AUTHORS`);
  if (pull.baseRef !== f.defaultBranch) return refuse(`it targets ${pull.baseRef}, not ${f.defaultBranch}`);
  if (pull.labels.includes(HOLD_LABEL)) return refuse(`it is labelled ${HOLD_LABEL}`);
  if (pull.headSha !== sha) return refuse(`the head moved: it is ${pull.headSha}`);
  if (pull.mergeable === null) return { kind: 'retry', why: 'GitHub is still computing mergeability' };
  if (pull.mergeable === false || pull.mergeableState === 'dirty') return refuse('it has a merge conflict');
  if (f.unresolvedThreads > 0) return refuse('a review thread is open');
  if (f.personApproved === false) return refuse('a person has not approved this head on GitHub, which this repository requires');

  // `branchChecks` covers classic protection and rulesets, and says when it could not read them.
  if (!f.branchChecks) return refuse('the desk could not read what the default branch requires');
  const required = [...new Set([...(f.requiredChecks ?? []), ...f.branchChecks])];
  if (!required.length) return refuse('the default branch requires no check the desk can see');
  if (f.checks.failed.length) return refuse(`failing: ${f.checks.failed.join(', ')}`);
  if (f.checks.pending.length) return { kind: 'retry', why: `pending: ${f.checks.pending.join(', ')}` };
  const gate = checkGate({ ...f, requiredChecks: required });
  if (gate.blocking.length) return refuse(`checks did not run: ${gate.blocking.join(', ')}`);

  // Unfiltered, as `queueBlock` reads it: a "Review again" tap does not clear a block until Codex answers again.
  const codex = f.codex.filter((r) => r.commitId === sha).sort((a, b) => b.submittedAt.localeCompare(a.submittedAt))[0];
  if (codex?.verdict === 'changes-requested') return refuse('Codex requested changes on the head');
  if (codex?.verdict === 'escalate') return refuse('Codex escalated it to a person');
  // A tap asked for a fresh verdict on this head, so the old clean one does not count.
  const fresh = codex && !(memory.requeueSha === sha && Date.parse(codex.submittedAt) <= Date.parse(memory.requeuedAt ?? ''));
  const claude = standingReview(f.claude ?? [], sha);
  if (claude?.verdict === 'changes-requested') return refuse('Claude requested changes on the head');
  if (fresh) return { kind: 'add', by: 'codex' };

  if (blockingRounds(f.codex).length >= MAX_ROUNDS + (memory.extraRounds ?? 0)) return refuse('Codex blocked it in two rounds, so a person looks');
  // A Qwen pass that holds the head in `decide` holds it here too.
  const qwen = memory.qwen?.sha === sha ? memory.qwen.verdict : undefined;
  if (qwen === 'running') return { kind: 'retry', why: 'the Qwen review is running' };
  if (qwen && qwen !== 'clean') return refuse(`the Qwen review of the head is ${qwen}`);
  if (!claude || claude.hosted) return refuse('there is no review of record on the head');
  const needsCodex = f.classification.tier >= 2 || Boolean(memory.secondOpinionAt) || f.codex.length > 0;
  if (needsCodex) {
    // A Claude review stands in only while the desk's own record says Codex is out for this head.
    const out = memory.queueFailedSha === sha && Date.parse(memory.queueHeldUntil ?? '') > (f.now ?? Date.now());
    if (!out) {
      if (memory.queuedSha === sha && memory.queueRunning) return { kind: 'retry', why: 'Codex is reviewing the head' };
      return refuse('this PR needs Codex, and the desk has no record that Codex is out of quota for the head');
    }
  }
  return { kind: 'add', by: 'claude' };
}

import { describe, expect, it } from 'bun:test';
import { queueRequestOf, requestRefusal } from './queue-request.js';
import type { Facts, PrMemory } from './decide.js';

const HEAD = 'a'.repeat(40);
const NOW = Date.parse('2026-10-16T12:00:00Z');
const out: PrMemory = { queuedSha: HEAD, queueFailedSha: HEAD, queueHeldUntil: '2026-10-17T00:00:00Z' };
const claude = (over = {}) => ({ verdict: 'no-blocking' as const, sha: HEAD, author: 'reviewer', url: 'u', at: '2026-10-16T01:00:00Z', ...over });
const codex = (verdict: 'no-blocking' | 'changes-requested' | 'escalate', commitId = HEAD) => ({ verdict, commitId, url: 'u', submittedAt: '2026-10-16T02:00:00Z' });

type Over = Omit<Partial<Facts>, 'pull'> & { pull?: Partial<Facts['pull']>; tier?: number };
function facts({ pull, tier = 0, ...over }: Over = {}): Facts {
  return {
    repoFullName: 'o/r',
    defaultBranch: 'main',
    authors: new Set(['author']),
    noCi: false,
    pull: { number: 5, title: 't', draft: false, author: 'author', headSha: HEAD, headRepo: 'o/r', baseRef: 'main', htmlUrl: 'h', labels: [], state: 'open', merged: false, mergeCommitSha: null, mergeable: true, mergeableState: 'clean', ...pull },
    classification: { tier, reasons: [], pathCount: 1 } as unknown as Facts['classification'],
    codex: [],
    claude: [claude()],
    claudeMode: true,
    checks: { total: 1, passed: 1, pending: [], failed: [], skipped: [], passedNames: ['validate'] },
    requiredChecks: ['validate'],
    branchChecks: ['validate'],
    unresolvedThreads: 0,
    memory: {},
    now: NOW,
    ...over,
  };
}
const why = (f: Facts) => {
  const v = requestRefusal(f, HEAD);
  return v.kind === 'add' ? `add:${v.by}` : `${v.kind}:${v.why}`;
};

describe('queueRequestOf', () => {
  const c = (body: string, author = 'Bot', updatedAt = '2026-10-16T01:00:00Z') => ({ author, body, htmlUrl: `u${updatedAt}`, updatedAt });
  const allowed = new Set(['bot']);

  it('reads the newest request of a listed login and its second line', () => {
    const r = queueRequestOf([c(`Merge desk: queue at ${'b'.repeat(40)}`), c(`Merge desk: queue at ${HEAD}\nAsked by: chat-0004`, 'bot', '2026-10-16T02:00:00Z')], allowed);
    expect(r).toMatchObject({ sha: HEAD, askedBy: 'chat-0004', author: 'bot' });
  });

  it('reads nothing from an unlisted login, a short sha, a quoted line or an empty list', () => {
    expect(queueRequestOf([c(`Merge desk: queue at ${HEAD}`, 'stranger')], allowed)).toBeNull();
    expect(queueRequestOf([c(`Merge desk: queue at ${HEAD.slice(0, 12)}`)], allowed)).toBeNull();
    expect(queueRequestOf([c(`text\nMerge desk: queue at ${HEAD}`)], allowed)).toBeNull();
    expect(queueRequestOf([c(`Merge desk: queue at ${HEAD}`)], new Set())).toBeNull();
  });

  it('does not copy odd text from the second line', () => {
    expect(queueRequestOf([c(`Merge desk: queue at ${HEAD}\nAsked by: <img> **x**`)], allowed)!.askedBy).toBe('not said');
  });
});

describe('requestRefusal', () => {
  it('adds a tier 0 head with a Claude review, and any tier with a clean Codex review', () => {
    expect(why(facts())).toBe('add:claude');
    expect(why(facts({ tier: 2, codex: [codex('no-blocking')], claude: [] }))).toBe('add:codex');
  });

  it('lets Claude stand in on tier 2 or a second opinion only while Codex is on record as out', () => {
    expect(why(facts({ tier: 2 }))).toStartWith('refuse:this PR needs Codex');
    expect(why(facts({ tier: 2, memory: out }))).toBe('add:claude');
    expect(why(facts({ memory: { secondOpinionAt: '2026-10-16T00:00:00Z' } }))).toStartWith('refuse:this PR needs Codex');
    expect(why(facts({ tier: 2, memory: { ...out, queueHeldUntil: '2026-10-16T11:00:00Z' } }))).toStartWith('refuse:');
    expect(why(facts({ tier: 2, memory: { ...out, queueFailedSha: 'b'.repeat(40) } }))).toStartWith('refuse:');
    expect(why(facts({ tier: 2, memory: { queuedSha: HEAD, queueRunning: true } }))).toStartWith('retry:Codex');
  });

  it('refuses every other gate', () => {
    const cases: [Over, string][] = [
      [{ pull: { state: 'closed' } }, 'not open'],
      [{ pull: { draft: true } }, 'draft'],
      [{ pull: { headRepo: 'x/r' } }, 'fork'],
      [{ pull: { author: 'stranger' } }, 'DESK_AUTHORS'],
      [{ pull: { baseRef: 'staging' } }, 'targets staging'],
      [{ pull: { labels: ['merge-desk/hold'] } }, 'labelled'],
      [{ pull: { headSha: 'b'.repeat(40) } }, 'head moved'],
      [{ pull: { mergeable: false } }, 'conflict'],
      [{ unresolvedThreads: 1 }, 'thread'],
      [{ personApproved: false }, 'has not approved'],
      [{ branchChecks: null }, 'could not read'],
      [{ branchChecks: undefined }, 'could not read'],
      [{ requiredChecks: null, branchChecks: [] }, 'requires no check'],
      [{ checks: { total: 1, passed: 0, pending: [], failed: ['validate'], skipped: [] } }, 'failing'],
      [{ checks: { total: 1, passed: 0, pending: ['validate'], failed: [], skipped: [] } }, 'retry:pending'],
      [{ checks: { total: 0, passed: 0, pending: [], failed: [], skipped: [] } }, 'did not run'],
      [{ codex: [codex('changes-requested')] }, 'Codex requested'],
      [{ codex: [codex('escalate')] }, 'escalated'],
      [{ codex: [codex('changes-requested', 'b'.repeat(40)), codex('changes-requested', 'c'.repeat(40))] }, 'two rounds'],
      [{ claude: [claude({ verdict: 'changes-requested' })], codex: [codex('no-blocking')] }, 'Claude requested'],
      [{ claude: [] }, 'no review of record'],
      [{ claude: [claude({ sha: 'b'.repeat(12) })] }, 'no review of record'],
      [{ claude: [claude({ hosted: true })] }, 'no review of record'],
    ];
    for (const [over, text] of cases) expect(why(facts(over))).toContain(text);
  });

  it('counts a review under the PR author login, since threads share it', () => {
    expect(why(facts({ claude: [claude({ author: 'author' })] }))).toBe('add:claude');
  });

  it('holds on a Qwen block and on a Codex block behind a Review again tap', () => {
    const qwen = (verdict: string) => ({ qwen: { sha: HEAD, verdict, at: '2026-10-16T01:00:00Z' } }) as PrMemory;
    expect(why(facts({ memory: qwen('block') }))).toStartWith('refuse:the Qwen');
    expect(why(facts({ memory: qwen('running') }))).toStartWith('retry:');
    expect(why(facts({ memory: qwen('clean') }))).toBe('add:claude');
    const tapped = { ...out, requeueSha: HEAD, requeuedAt: '2026-10-16T03:00:00Z' };
    expect(why(facts({ memory: tapped, codex: [codex('changes-requested')] }))).toContain('Codex requested');
    expect(why(facts({ tier: 2, memory: tapped, codex: [codex('no-blocking')] }))).toBe('add:claude');
  });

  it('adds a clean Codex head after two earlier blocked rounds', () => {
    expect(why(facts({ codex: [codex('changes-requested', 'b'.repeat(40)), codex('changes-requested', 'c'.repeat(40)), codex('no-blocking')] }))).toBe('add:codex');
  });

  it('answers to the branch list, and refuses when it cannot be read whatever the other list says', () => {
    expect(why(facts({ requiredChecks: null }))).toBe('add:claude');
    expect(why(facts({ branchChecks: ['gate'] }))).toContain('gate (not reported)');
    expect(why(facts({ requiredChecks: ['validate'], branchChecks: null }))).toContain('could not read');
  });

  it('waits while GitHub computes mergeability', () => {
    expect(why(facts({ pull: { mergeable: null } }))).toStartWith('retry:');
  });
});

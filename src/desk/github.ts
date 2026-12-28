/**
 * The merge desk's GitHub client (PET-645). It speaks as Reflex's own GitHub App.
 *
 * ⚠ THE APP KEY NEVER LEAVES THIS PROCESS. The key signs a ten-minute JWT, the JWT buys an
 * installation token, and the token is cached until five minutes before it expires. No
 * token or key is logged, and no error message carries one.
 *
 * ⚠ fetch HAS NO DEFAULT TIMEOUT. Every call carries one, so a stalled API cannot hang a
 * poll forever and stop every later one.
 */
import { createSign } from 'node:crypto';
import type { PullComment } from './claude-review.js';
import { GITHUB_API as API, githubHeaders } from '../vendors/github.js';

const REQUEST_TIMEOUT_MS = 20_000;
/** Answers kept for conditional reads. A pass over the watched repos needs a few hundred. */
const CACHE_ENTRIES = 2000;

/** What the client read since the last `takeUsage`. `unchanged` answers cost nothing against GitHub's hourly limit. */
export interface GitHubUsage {
  reads: number;
  unchanged: number;
  /** GitHub's own count of what is left this hour, or null when no answer carried it. */
  remaining: number | null;
}

export interface PullSummary {
  number: number;
  title: string;
  draft: boolean;
  author: string;
  headSha: string;
  headRepo: string;
  baseRef: string;
  htmlUrl: string;
  labels: string[];
}

export interface PullDetail extends PullSummary {
  state: string;
  merged: boolean;
  /** The merge commit once merged; GitHub's test merge commit before that. */
  mergeCommitSha: string | null;
  /** null while GitHub is still computing it. */
  mergeable: boolean | null;
  mergeableState: string;
}

export interface Review {
  id: number;
  author: string;
  commitId: string;
  state: string;
  body: string;
  htmlUrl: string;
  submittedAt: string;
}

export interface CheckSummary {
  /** Check runs and commit statuses on the head, counted together. */
  total: number;
  passed: number;
  /** Names of the check runs and statuses that passed. */
  passedNames?: string[];
  pending: string[];
  failed: string[];
  /** Check runs that finished skipped or neutral. They ran nothing, so they never count as a pass. */
  skipped: string[];
}

export interface FileChange {
  path: string;
  previousPath?: string;
}

export type MergeResult = { ok: true; sha: string } | { ok: false; status: number; message: string };

export class GitHubError extends Error {
  constructor(
    readonly what: string,
    readonly status: number,
    detail: string,
  ) {
    super(`${what} failed: GitHub answered HTTP ${status} ${detail}`.trim());
  }
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

/** A GitHub App JWT. iat sits 60 seconds in the past to absorb clock skew, as GitHub advises. */
export function appJwt(appId: string, privateKeyPem: string, nowSec = Math.floor(Date.now() / 1000)): string {
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: appId }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${base64url(signer.sign(privateKeyPem))}`;
}

type Fetch = typeof fetch;

export interface GitHubAppOptions {
  appId: string;
  installationId: string;
  privateKeyPem: string;
  org: string;
  fetchImpl?: Fetch;
  now?: () => number;
}

interface RawCreated {
  number: number;
  html_url: string;
  user: { login: string } | null;
}
const created = (r: RawCreated) => ({ number: r.number, url: r.html_url, author: r.user?.login ?? '' });

export class GitHubApp {
  private token: { value: string; expiresAt: number } | null = null;
  private readonly fetchImpl: Fetch;
  private readonly now: () => number;

  /**
   * The last answer of each read, by URL and Accept. GitHub re-checks it on every call: an unchanged one answers 304,
   * which does not count against the hourly limit. The desk polls every few minutes and most of what it reads is the same.
   */
  private readonly answers = new Map<string, { etag: string; body: string; headers: [string, string][] }>();
  private usage: GitHubUsage = { reads: 0, unchanged: 0, remaining: null };

  constructor(private readonly opts: GitHubAppOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  private async installationToken(): Promise<string> {
    if (this.token && this.token.expiresAt - this.now() > 5 * 60_000) return this.token.value;
    const jwt = appJwt(this.opts.appId, this.opts.privateKeyPem, Math.floor(this.now() / 1000));
    const res = await this.fetchImpl(`${API}/app/installations/${this.opts.installationId}/access_tokens`, {
      method: 'POST',
      headers: this.headers(jwt),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new GitHubError('minting an installation token', res.status, await short(res));
    const body = (await res.json()) as { token: string; expires_at: string };
    this.token = { value: body.token, expiresAt: Date.parse(body.expires_at) };
    return body.token;
  }

  private headers(bearer: string): Record<string, string> {
    return githubHeaders('pete-bot-merge-desk', bearer);
  }

  async request(path: string, init: { method?: string; body?: unknown; accept?: string } = {}): Promise<Response> {
    const token = await this.installationToken();
    const headers = this.headers(token);
    if (init.accept) headers.Accept = init.accept;
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    const url = path.startsWith('https://') ? path : `${API}${path}`;
    const method = init.method ?? 'GET';
    const key = `${headers.Accept ?? ''} ${url}`;
    const known = method === 'GET' ? this.answers.get(key) : undefined;
    if (known) headers['If-None-Match'] = known.etag;
    const res = await this.fetchImpl(url, {
      method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return method === 'GET' ? this.remember(key, known, res) : res;
  }

  private async remember(key: string, known: { etag: string; body: string; headers: [string, string][] } | undefined, res: Response): Promise<Response> {
    this.usage.reads++;
    const left = res.headers.get('x-ratelimit-remaining');
    if (left !== null) this.usage.remaining = Number(left);
    this.answers.delete(key);
    if (res.status === 304 && known) {
      this.usage.unchanged++;
      // Set again, so the least recently read answer is the first one dropped.
      this.answers.set(key, known);
      return new Response(known.body, { status: 200, headers: known.headers });
    }
    const etag = res.headers.get('etag');
    if (res.status !== 200 || !etag) return res;
    const body = await res.text();
    const kept: [string, string][] = [['content-type', res.headers.get('content-type') ?? '']];
    this.answers.set(key, { etag, body, headers: kept });
    if (this.answers.size > CACHE_ENTRIES) this.answers.delete(this.answers.keys().next().value as string);
    return new Response(body, { status: 200, headers: kept });
  }

  /** The counts since the last call, for the desk's poll line. */
  takeUsage(): GitHubUsage {
    const out = this.usage;
    this.usage = { reads: 0, unchanged: 0, remaining: out.remaining };
    return out;
  }

  private async json<T>(what: string, path: string, init?: Parameters<GitHubApp['request']>[1]): Promise<T> {
    const res = await this.request(path, init);
    if (!res.ok) throw new GitHubError(what, res.status, await short(res));
    return (await res.json()) as T;
  }

  /** Follows `per_page=100` pages to the end, up to a bound that no real PR reaches. */
  private async pages<T>(what: string, path: string, maxPages = 30): Promise<T[]> {
    const out: T[] = [];
    const sep = path.includes('?') ? '&' : '?';
    for (let page = 1; page <= maxPages; page++) {
      const batch = await this.json<T[]>(what, `${path}${sep}per_page=100&page=${page}`);
      out.push(...batch);
      if (batch.length < 100) return out;
    }
    throw new Error(`${what}: more than ${maxPages * 100} items, refusing to judge a partial list`);
  }

  /** One GET, parsed. The reports (PET-701) read through it; it can write nothing. */
  async get<T>(what: string, path: string): Promise<T> {
    return this.json<T>(what, path);
  }

  private repoPath(repo: string): string {
    return `/repos/${this.opts.org}/${repo}`;
  }

  /** The open PR whose head is this branch of this repository, or null. */
  async openPullFor(repo: string, branch: string): Promise<{ number: number; url: string; author: string } | null> {
    const raw = await this.json<RawCreated[]>(`looking for ${repo}'s open PR from ${branch}`, `${this.repoPath(repo)}/pulls?state=open&head=${this.opts.org}:${encodeURIComponent(branch)}`);
    return raw[0] ? created(raw[0]) : null;
  }

  async aheadBy(repo: string, base: string, branch: string): Promise<number> {
    const r = await this.json<{ ahead_by: number }>(`comparing ${branch} with ${base}`, `${this.repoPath(repo)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(branch)}`);
    return r.ahead_by;
  }

  async createPull(repo: string, head: string, base: string, title: string, body: string): Promise<{ number: number; url: string; author: string }> {
    return created(await this.json<RawCreated>(`opening a PR in ${repo} from ${head}`, `${this.repoPath(repo)}/pulls`, { method: 'POST', body: { title, head, base, body } }));
  }

  async listOpenPulls(repo: string): Promise<PullSummary[]> {
    const raw = await this.pages<RawPull>(`listing ${repo}'s open PRs`, `${this.repoPath(repo)}/pulls?state=open`);
    return raw.map(summary);
  }

  /**
   * PRs of any state last updated at or after `sinceIso`, newest first. It stops at the first page that
   * reaches past the cutoff, so a long-lived repo costs a page or two. `complete` is false when it hit
   * `maxPages` first, so a caller says the list may be partial instead of claiming it read everything.
   */
  async listRecentPulls(repo: string, sinceIso: string, maxPages = 10): Promise<{ pulls: Array<{ number: number; updatedAt: string }>; complete: boolean }> {
    const cutoff = Date.parse(sinceIso);
    const pulls: Array<{ number: number; updatedAt: string }> = [];
    for (let page = 1; page <= maxPages; page++) {
      const batch = await this.json<Array<{ number: number; updated_at: string }>>(
        `listing ${repo}'s recent PRs`,
        `${this.repoPath(repo)}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=${page}`,
      );
      for (const p of batch) {
        if (Date.parse(p.updated_at) < cutoff) return { pulls, complete: true };
        pulls.push({ number: p.number, updatedAt: p.updated_at });
      }
      if (batch.length < 100) return { pulls, complete: true };
    }
    return { pulls, complete: false };
  }

  async getPull(repo: string, n: number): Promise<PullDetail> {
    const raw = await this.json<RawPull>(`reading ${repo}#${n}`, `${this.repoPath(repo)}/pulls/${n}`);
    return {
      ...summary(raw),
      state: raw.state,
      merged: Boolean(raw.merged),
      mergeCommitSha: raw.merge_commit_sha ?? null,
      mergeable: raw.mergeable ?? null,
      mergeableState: raw.mergeable_state ?? 'unknown',
    };
  }

  async listFiles(repo: string, n: number): Promise<FileChange[]> {
    const raw = await this.pages<{ filename: string; previous_filename?: string }>(
      `listing ${repo}#${n}'s files`,
      `${this.repoPath(repo)}/pulls/${n}/files`,
    );
    return raw.map((f) => ({ path: f.filename, previousPath: f.previous_filename }));
  }

  async listReviews(repo: string, n: number): Promise<Review[]> {
    const raw = await this.pages<RawReview>(`listing ${repo}#${n}'s reviews`, `${this.repoPath(repo)}/pulls/${n}/reviews`);
    return raw.map((r) => ({
      id: r.id,
      author: r.user?.login ?? '',
      commitId: r.commit_id ?? '',
      state: r.state,
      body: r.body ?? '',
      htmlUrl: r.html_url,
      submittedAt: r.submitted_at ?? '',
    }));
  }

  /** The PR's conversation comments (not inline review comments), oldest first. */
  async listComments(repo: string, n: number): Promise<PullComment[]> {
    const raw = await this.pages<RawComment>(`listing ${repo}#${n}'s comments`, `${this.repoPath(repo)}/issues/${n}/comments`);
    return raw.map((c) => ({ author: c.user?.login ?? '', body: c.body ?? '', htmlUrl: c.html_url, updatedAt: c.updated_at ?? c.created_at }));
  }

  /**
   * Check runs and commit statuses on one commit. Only the latest run of each check counts.
   * A skipped or neutral run is not a pass: it lands in `skipped`, and the desk asks Pedro.
   * A partial read of either list throws, so a failure on page two can't go unseen.
   */
  async checks(repo: string, sha: string): Promise<CheckSummary> {
    const runs = await this.json<{ total_count: number; check_runs: RawCheckRun[] }>(
      `reading checks on ${sha.slice(0, 7)}`,
      `${this.repoPath(repo)}/commits/${sha}/check-runs?filter=latest&per_page=100`,
    );
    if (runs.total_count > runs.check_runs.length) {
      throw new Error(`${runs.total_count} check runs on ${sha.slice(0, 7)}, more than one page; refusing a partial read`);
    }
    const statuses = await this.json<{ state: string; total_count: number; statuses: { context: string; state: string }[] }>(
      `reading statuses on ${sha.slice(0, 7)}`,
      `${this.repoPath(repo)}/commits/${sha}/status?per_page=100`,
    );
    if (statuses.total_count > statuses.statuses.length) {
      throw new Error(`${statuses.total_count} commit statuses on ${sha.slice(0, 7)}, more than one page; refusing a partial read`);
    }
    const out: CheckSummary = { total: 0, passed: 0, passedNames: [], pending: [], failed: [], skipped: [] };
    for (const run of runs.check_runs) {
      out.total++;
      if (run.status !== 'completed') out.pending.push(run.name);
      else if (run.conclusion === 'success') {
        out.passed++;
        out.passedNames!.push(run.name);
      }
      else if (run.conclusion === 'skipped' || run.conclusion === 'neutral') out.skipped.push(`${run.name} (${run.conclusion})`);
      else out.failed.push(`${run.name} (${run.conclusion})`);
    }
    for (const s of statuses.statuses) {
      out.total++;
      if (s.state === 'success') {
        out.passed++;
        out.passedNames!.push(s.context);
      }
      else if (s.state === 'pending') out.pending.push(s.context);
      else out.failed.push(`${s.context} (${s.state})`);
    }
    // GitHub reports "pending" for a commit with no statuses, so the aggregate counts only
    // when contexts exist. It catches a context the list above did not explain.
    if (statuses.total_count > 0 && statuses.state !== 'success' && !out.failed.length && !out.pending.length) {
      (statuses.state === 'pending' ? out.pending : out.failed).push(`combined status (${statuses.state})`);
    }
    return out;
  }

  /**
   * The status checks branch protection requires on `branch`, or null when they cannot be
   * read (no protection, no permission, any error). Null is "unknown", never "none": the
   * desk then treats every skipped check as a check that did not run.
   */
  async requiredChecks(repo: string, branch: string): Promise<string[] | null> {
    try {
      const r = await this.json<{ contexts?: string[]; checks?: { context: string }[] }>(
        `reading ${repo}'s required checks`,
        `${this.repoPath(repo)}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`,
      );
      const names = new Set([...(r.contexts ?? []), ...(r.checks ?? []).map((c) => c.context)]);
      return names.size ? [...names] : null;
    } catch {
      return null;
    }
  }

  /** Unresolved review threads. A thread on an outdated line still counts until someone resolves it. */
  async unresolvedThreads(repo: string, n: number): Promise<number> {
    const query = `query($owner:String!,$repo:String!,$n:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$n){reviewThreads(first:100){totalCount nodes{isResolved}}}}}`;
    const body = await this.json<{
      data?: { repository?: { pullRequest?: { reviewThreads: { totalCount: number; nodes: { isResolved: boolean }[] } } } };
      errors?: { message: string }[];
    }>(`reading ${repo}#${n}'s review threads`, '/graphql', {
      method: 'POST',
      body: { query, variables: { owner: this.opts.org, repo, n } },
    });
    const threads = body.data?.repository?.pullRequest?.reviewThreads;
    if (body.errors?.length || !threads) {
      throw new Error(`reading ${repo}#${n}'s review threads: ${body.errors?.[0]?.message ?? 'no data'}`);
    }
    if (threads.totalCount > threads.nodes.length) {
      throw new Error(`${repo}#${n} has ${threads.totalCount} review threads, more than one page; refusing a partial read`);
    }
    return threads.nodes.filter((t) => !t.isResolved).length;
  }

  async defaultBranch(repo: string): Promise<string> {
    const r = await this.json<{ default_branch: string }>(`reading ${repo}`, this.repoPath(repo));
    return r.default_branch;
  }

  /** One file's text on a ref, or null when the file is not there. */
  async fileText(repo: string, path: string, ref: string): Promise<string | null> {
    const res = await this.request(`${this.repoPath(repo)}/contents/${path}?ref=${encodeURIComponent(ref)}`, {
      accept: 'application/vnd.github.raw',
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new GitHubError(`reading ${repo}:${path}`, res.status, await short(res));
    return res.text();
  }

  /** File names in one directory on a ref; an absent directory is an empty list. */
  async listDir(repo: string, path: string, ref: string): Promise<string[]> {
    const res = await this.request(`${this.repoPath(repo)}/contents/${path}?ref=${encodeURIComponent(ref)}`);
    if (res.status === 404) return [];
    if (!res.ok) throw new GitHubError(`listing ${repo}:${path}`, res.status, await short(res));
    const entries = (await res.json()) as { type: string; name: string }[];
    return entries.filter((e) => e.type === 'file').map((e) => e.name);
  }

  async approve(repo: string, n: number, sha: string, body: string): Promise<void> {
    await this.json(`approving ${repo}#${n}`, `${this.repoPath(repo)}/pulls/${n}/reviews`, {
      method: 'POST',
      body: { commit_id: sha, event: 'APPROVE', body },
    });
  }

  /** A squash merge pinned to `sha`. GitHub refuses it with 409 when the head has moved. */
  async merge(repo: string, n: number, sha: string, title: string): Promise<MergeResult> {
    const res = await this.request(`${this.repoPath(repo)}/pulls/${n}/merge`, {
      method: 'PUT',
      body: { sha, merge_method: 'squash', commit_title: `${title} (#${n})` },
    });
    if (res.ok) {
      const body = (await res.json()) as { sha: string };
      return { ok: true, sha: body.sha };
    }
    return { ok: false, status: res.status, message: await short(res) };
  }

  /** True when `sha` is on `branch`: the branch is that commit or descends from it. */
  async onBranch(repo: string, sha: string, branch: string): Promise<boolean> {
    const r = await this.json<{ status: string }>(
      `comparing ${sha.slice(0, 7)} with ${branch}`,
      `${this.repoPath(repo)}/compare/${sha}...${encodeURIComponent(branch)}`,
    );
    return r.status === 'identical' || r.status === 'ahead';
  }

  /** The PR's unified diff. A failed read throws, so an empty diff never passes for a clean one. */
  async diff(repo: string, n: number): Promise<string> {
    const res = await this.request(`${this.repoPath(repo)}/pulls/${n}`, { accept: 'application/vnd.github.diff' });
    if (!res.ok) throw new GitHubError(`reading the diff of ${repo}#${n}`, res.status, await short(res));
    const text = await res.text();
    if (!text.trim()) throw new Error(`the diff of ${repo}#${n} came back empty`);
    return text;
  }

  /** The diff of one commit against its base, so a push during a review cannot swap what was read. */
  async diffAt(repo: string, base: string, sha: string): Promise<string> {
    const res = await this.request(`${this.repoPath(repo)}/compare/${encodeURIComponent(base)}...${sha}`, { accept: 'application/vnd.github.diff' });
    if (!res.ok) throw new GitHubError(`reading the diff of ${repo} at ${sha.slice(0, 12)}`, res.status, await short(res));
    const text = await res.text();
    if (!text.trim()) throw new Error(`the diff of ${repo} at ${sha.slice(0, 12)} came back empty`);
    return text;
  }

  /**
   * Adds a PR to its branch's merge queue, pinned to `sha`. GitHub has this in GraphQL only.
   * A refusal comes back as HTTP 200 with `errors`, so both count as a failure.
   */
  async enqueue(repo: string, n: number, sha: string): Promise<void> {
    const what = `adding ${repo}#${n} to the merge queue`;
    const id = await this.nodeId(what, repo, n);
    const data = await this.graphql<{ enqueuePullRequest?: { mergeQueueEntry?: { id?: string } | null } | null }>(
      what,
      'mutation($id: ID!, $oid: GitObjectID!) { enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $oid }) { mergeQueueEntry { id } } }',
      { id, oid: sha },
    );
    if (!data.enqueuePullRequest?.mergeQueueEntry?.id) throw new Error(`${what}: GitHub returned no queue entry`);
  }

  private async graphql<T>(what: string, query: string, variables: Record<string, string>): Promise<T> {
    const res = await this.json<{ data?: T; errors?: { message?: string }[] }>(what, '/graphql', { method: 'POST', body: { query, variables } });
    if (res.errors?.length || !res.data) throw new Error(`${what}: ${res.errors?.map((e) => e.message).join('; ').slice(0, 300) || 'GitHub returned no data'}`);
    return res.data;
  }

  private async nodeId(what: string, repo: string, n: number): Promise<string> {
    const pull = await this.json<{ node_id?: string }>(what, `${this.repoPath(repo)}/pulls/${n}`);
    if (!pull.node_id) throw new Error(`${what}: the PR has no node id`);
    return pull.node_id;
  }

  /** True while the PR sits in its branch's merge queue. */
  async inMergeQueue(repo: string, n: number): Promise<boolean> {
    const what = `reading the merge queue for ${repo}#${n}`;
    const id = await this.nodeId(what, repo, n);
    const data = await this.graphql<{ node?: { isInMergeQueue?: boolean } }>(what, 'query($id: ID!) { node(id: $id) { ... on PullRequest { isInMergeQueue } } }', { id });
    if (typeof data.node?.isInMergeQueue !== 'boolean') throw new Error(`${what}: GitHub did not say`);
    return data.node.isInMergeQueue;
  }

  async dequeue(repo: string, n: number): Promise<void> {
    const what = `removing ${repo}#${n} from the merge queue`;
    const id = await this.nodeId(what, repo, n);
    await this.graphql(what, 'mutation($id: ID!) { dequeuePullRequest(input: { id: $id }) { mergeQueueEntry { id } } }', { id });
  }

  /** First lines of the newest commits on a branch. A failed read throws; an empty list is a real answer only with no throw. */
  async recentCommitSubjects(repo: string, branch: string, count = 100): Promise<string[]> {
    const raw = await this.json<{ commit: { message: string } }[]>(
      `listing recent commits on ${repo}@${branch}`,
      `${this.repoPath(repo)}/commits?sha=${encodeURIComponent(branch)}&per_page=${count}`,
    );
    return raw.map((c) => c.commit.message.split('\n', 1)[0] ?? '');
  }

  /** A text file on the default branch, or null when it does not exist. The bell reads the chat registry with it. */
  async readFile(repo: string, path: string): Promise<string | null> {
    const res = await this.request(`${this.repoPath(repo)}/contents/${path.split('/').map(encodeURIComponent).join('/')}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new GitHubError(`reading ${repo}/${path}`, res.status, await short(res));
    const body = (await res.json()) as { content?: string; encoding?: string };
    if (body.encoding !== 'base64' || typeof body.content !== 'string') throw new Error(`reading ${repo}/${path}: not a file`);
    return Buffer.from(body.content, 'base64').toString('utf8');
  }

  async comment(repo: string, n: number, body: string): Promise<void> {
    await this.json(`commenting on ${repo}#${n}`, `${this.repoPath(repo)}/issues/${n}/comments`, {
      method: 'POST',
      body: { body },
    });
  }
}

interface RawPull {
  number: number;
  title: string;
  draft?: boolean;
  state: string;
  merged?: boolean;
  merge_commit_sha?: string | null;
  mergeable?: boolean | null;
  mergeable_state?: string;
  html_url: string;
  user: { login: string } | null;
  head: { sha: string; repo: { full_name: string } | null };
  base: { ref: string };
  labels?: { name: string }[];
}

interface RawComment {
  user: { login: string } | null;
  body: string | null;
  html_url: string;
  created_at: string;
  updated_at?: string;
}

interface RawReview {
  id: number;
  user: { login: string } | null;
  commit_id: string | null;
  state: string;
  body: string | null;
  html_url: string;
  submitted_at?: string;
}

interface RawCheckRun {
  name: string;
  status: string;
  conclusion: string | null;
}

function summary(raw: RawPull): PullSummary {
  return {
    number: raw.number,
    title: raw.title,
    draft: Boolean(raw.draft),
    author: raw.user?.login ?? '',
    headSha: raw.head.sha,
    headRepo: raw.head.repo?.full_name ?? '',
    baseRef: raw.base.ref,
    htmlUrl: raw.html_url,
    labels: (raw.labels ?? []).map((l) => l.name),
  };
}

async function short(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  return text.slice(0, 200);
}

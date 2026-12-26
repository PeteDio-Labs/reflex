/**
 * Stopped deploys outside petedio-iac (Pedro, 2026-12-26). The job tracker reads petedio-iac's runs with the
 * lab-action App, which reaches no other repository. This reads the other deploying repositories with the merge
 * desk's App, which holds `checks: read`: a deploy job is a check run on its `main` commit. So it names the job,
 * not the step, and it needs no new permission.
 *
 * A repository the desk's App cannot read is named in the log, never read as healthy. `hippocampus` and
 * `medulla` are outside that App, so their workflows report to `/v1/deploy-stopped` instead.
 */
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { stoppedAlert, type Alert } from './alert.js';

/** Each repository's deploy jobs, by name, and whether they run Ansible. Its other jobs are CI and stay quiet. */
export const DEPLOY_REPOS: Readonly<Record<string, { jobs: readonly string[]; ansible: boolean }>> = {
  'petedio-media-control': { jobs: ['deploy'], ansible: true },
  'petedio-search': { jobs: ['deploy'], ansible: true },
  reflex: { jobs: ['deploy', 'barrier', 'dashboard', 'publish'], ansible: true },
  'petedio-media-iac': { jobs: ['apply', 'run'], ansible: true },
  'pdlabs-portfolio': { jobs: ['deploy'], ansible: false },
};

/** Commits of `main` read per repository, so a push that follows a failed one does not hide it. */
const COMMITS = 3;
const SEEN_MAX = 500;

interface CheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  completed_at: string | null;
  html_url: string;
  app?: { slug?: string };
}

export interface RepoDeployDeps {
  org: string;
  /** One GET through the merge desk's App, or null while the desk is off. */
  github: () => { get<T>(what: string, path: string): Promise<T> } | null;
  alert: (a: Alert) => Promise<boolean>;
  statePath: string;
  maxAgeMs: number;
  log: { info: (m: string) => void; error: (m: string) => void };
  now?: () => number;
}

export class RepoDeploys {
  private seen = new Set<number>();
  private busy = false;
  private lastSummary = '';

  constructor(private readonly d: RepoDeployDeps) {
    if (existsSync(d.statePath)) for (const id of (JSON.parse(readFileSync(d.statePath, 'utf8')) as { seen?: number[] }).seen ?? []) this.seen.add(id);
  }

  async tick(): Promise<void> {
    const gh = this.d.github();
    if (this.busy) return;
    if (!gh) return this.summary('[Deploys] the merge desk is off, so no other repository is watched');
    this.busy = true;
    const unread: string[] = [];
    try {
      for (const [repo, spec] of Object.entries(DEPLOY_REPOS)) {
        try {
          const base = `/repos/${this.d.org}/${repo}`;
          const commits = await gh.get<Array<{ sha: string }>>(`listing ${repo}'s commits`, `${base}/commits?per_page=${COMMITS}`);
          for (const c of commits) {
            const body = await gh.get<{ check_runs: CheckRun[] }>(`reading ${repo}'s checks`, `${base}/commits/${c.sha}/check-runs?per_page=100`);
            for (const run of body.check_runs) await this.check(repo, spec, run);
          }
        } catch (e) {
          unread.push(repo);
          if (!this.lastSummary.includes(repo)) this.d.log.error(`[Deploys] ${repo}: ${(e as Error).message.slice(0, 160)}`);
        }
      }
      const total = Object.keys(DEPLOY_REPOS).length;
      this.summary(`[Deploys] read ${total - unread.length} of ${total} repositories${unread.length ? `; could not read ${unread.join(', ')}` : ''}`);
    } finally {
      this.busy = false;
    }
  }

  private async check(repo: string, spec: (typeof DEPLOY_REPOS)[string], run: CheckRun): Promise<void> {
    if (run.app?.slug !== 'github-actions' || run.status !== 'completed' || !spec.jobs.includes(run.name)) return;
    if (run.conclusion !== 'failure' && run.conclusion !== 'timed_out') return;
    const age = (this.d.now ?? Date.now)() - Date.parse(run.completed_at ?? '');
    if (!(age <= this.d.maxAgeMs) || this.seen.has(run.id)) return;
    const alert = stoppedAlert({ workflow: repo, title: `${repo} ${run.name}`, pet: null, failed: null, url: run.html_url });
    // A check run names no step, so the message must not claim GitHub named none.
    alert.message = `A deploy stopped: the ${run.name} job in ${repo}. It may be partly applied. Open the run to see why.`;
    if (!(await this.d.alert({ ...alert, ansible: spec.ansible }))) return;
    this.seen.add(run.id);
    this.save();
  }

  private summary(line: string): void {
    if (line !== this.lastSummary) this.d.log.info(line);
    this.lastSummary = line;
  }

  private save(): void {
    const seen = [...this.seen].sort((a, b) => b - a).slice(0, SEEN_MAX);
    this.seen = new Set(seen);
    const tmp = `${this.d.statePath}.tmp`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeSync(fd, JSON.stringify({ seen }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.d.statePath);
  }
}

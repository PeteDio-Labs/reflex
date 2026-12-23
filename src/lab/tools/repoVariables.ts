/**
 * list_repo_variables: the Actions variables of a lab repository (PET-1146).
 *
 * ⚠ NEEDS A NEW APP PERMISSION. The GitHub App must hold "Variables: read". Until Pedro grants it, the token mint
 * fails and the tool says so.
 *
 * ⚠ ONLY LISTED NAMES SHOW A VALUE, the same list `scripts/lab-repo-vars.txt` holds in petedio-iac. Another
 * variable is named, so a reader knows it exists, and its value stays unread by the caller.
 */
import { z } from 'zod';
import { repoReadToken, type RepoTokenOptions } from './githubToken.js';
import { fetchWithTimeout, LabToolError, type LabTool } from './types.js';

export const VARIABLE_REPOS = ['petedio-iac', 'petedio-media-iac'] as const;
export const SHOWN = ['ALLOW_DESTROY', 'MANAGE_BACKUP_JOB', 'MANAGE_RESOURCE_POOL', 'EMAIL_ROUTING_LIVE', 'EMAIL_ROUTING_FORWARD'];

export function repoVariablesTool(cfg: Omit<RepoTokenOptions, 'repo' | 'permissions'>): LabTool {
  const input = z.strictObject({ repo: z.enum(VARIABLE_REPOS).describe('petedio-iac or petedio-media-iac') });
  // One minter per repository, so its cached token is reused.
  const minters = new Map<string, () => Promise<string>>();
  const minter = (repo: string) => {
    let m = minters.get(repo);
    if (!m) minters.set(repo, (m = repoReadToken({ ...cfg, repo, permissions: { actions_variables: 'read' } })));
    return m;
  };
  return {
    name: 'list_repo_variables',
    description: 'The GitHub Actions variables set on a lab repository, now. Values show for the allowlisted switches only; other variables are named.',
    input,
    async run({ repo }: z.infer<typeof input>) {
      let token: string;
      try {
        token = await minter(repo)();
      } catch (err) {
        const message = (err as Error).message;
        const hint = /HTTP (403|422)/.test(message) ? ' The App may not hold "Variables: read".' : '';
        throw new LabToolError(`${message}.${hint}`);
      }
      const res = await fetchWithTimeout(
        cfg.fetchImpl ?? fetch,
        `https://api.github.com/repos/PeteDio-Labs/${repo}/actions/variables?per_page=30`,
        { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'lab-agent' }, redirect: 'error' },
        15_000,
        'GitHub variables',
      );
      if (!res.ok) throw new LabToolError(`GitHub answered HTTP ${res.status} for the variables of ${repo}`);
      const body = (await res.json()) as { total_count?: number; variables?: { name: string; value: string }[] };
      if (!Array.isArray(body.variables)) throw new LabToolError('GitHub answered with no variables field');
      const total = body.total_count ?? body.variables.length;
      // A partial page would report a set switch as unset.
      if (total > body.variables.length) throw new LabToolError(`${repo} has ${total} variables and only ${body.variables.length} were read`);
      const shown = body.variables.filter((v) => SHOWN.includes(v.name)).map((v) => ({ name: v.name, value: v.value }));
      const other = body.variables.filter((v) => !SHOWN.includes(v.name)).map((v) => v.name);
      return { source: `GitHub Actions variables of ${repo}: ${body.variables.length} of ${total} read`, data: { shown, unset: SHOWN.filter((n) => !shown.some((v) => v.name === n)), other } };
    },
  };
}

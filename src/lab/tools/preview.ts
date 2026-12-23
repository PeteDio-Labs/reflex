/**
 * preview_change: what a pull request will touch, read from the comments CI already posts.
 *
 * `petedio-iac` and `petedio-media-iac` post two comments from github-actions[bot]:
 * `<!-- pr-touch -->` (Terraform roots, playbooks, inventory groups, monitors, flags, with a
 * `<!-- pr-touch-json {...} -->` marker at the end) and `<!-- terraform-plan-comment -->` (the
 * plan's addresses and counts). This tool reads both and returns them, so a thread can check the
 * "before" without opening the PR.
 *
 * ⚠ IT READS COMMENTS, NOT LIVE STATE. Pair it with list_guests and check_monitors for state.
 * ⚠ ONLY github-actions[bot] COMMENTS COUNT. Anyone can comment on a public repo, so a comment
 * from another login is ignored, and a missing marker is reported as missing, never as "touches
 * nothing".
 * ⚠ A workflow in the same repository can also post as that bot, so a PR author with push access can forge a
 * comment. The read is for a thread's planning. It does not replace the plan on merge.
 * ⚠ TWO PUBLIC REPOSITORIES ONLY, read without a credential.
 */
import { z } from 'zod';
import { capText, fetchWithTimeout, LabToolError, type LabTool } from './types.js';
import { GITHUB_API, githubHeaders } from '../../vendors/github.js';

export const PREVIEW_REPOS = ['petedio-iac', 'petedio-media-iac'] as const;
const OWNER = 'PeteDio-Labs';
const BOT = 'github-actions[bot]';
/** GitHub's id for the github-actions app's bot user. */
const BOT_ID = 41898282;

export interface PreviewConfig {
  timeoutMs?: number;
  fetch?: typeof fetch;
}

interface Comment {
  user?: { login?: string; type?: string; id?: number };
  body?: string;
  updated_at?: string;
}

const input = z.object({
  repo: z.enum(PREVIEW_REPOS).describe('petedio-iac or petedio-media-iac'),
  pr: z.number().int().min(1).describe('Pull request number'),
});

/** The bot's latest comment that starts with the marker, or null. Exported for tests. */
export function botComment(comments: Comment[], mark: string): string | null {
  const hits = comments.filter((c) => c.user?.login === BOT && c.user.type === 'Bot' && c.user.id === BOT_ID && typeof c.body === 'string' && c.body.startsWith(mark));
  return hits.length ? hits[hits.length - 1]!.body! : null;
}

/** The JSON in the `pr-touch-json` marker, or null when absent or malformed. Exported for tests. */
export function touchJson(body: string): unknown | null {
  const m = /<!-- pr-touch-json (\{.*\}) -->/s.exec(body);
  if (!m) return null;
  try {
    return JSON.parse(m[1]!);
  } catch {
    return null;
  }
}

export function previewChangeTool(cfg: PreviewConfig = {}): LabTool<typeof input> {
  return {
    name: 'preview_change',
    description:
      'What a pull request in petedio-iac or petedio-media-iac will touch: the Terraform roots, Ansible playbooks, inventory groups, monitors and flags from the pr-touch comment, ' +
      'and the Terraform plan summary from the plan comment. It reads the comments CI posted, not live state. Use it before you code against a host, and pair it with list_guests and check_monitors.',
    input,
    async run({ repo, pr }) {
      const comments: Comment[] = [];
      for (let page = 1; page <= 5; page++) {
        const res = await fetchWithTimeout(
          cfg.fetch ?? fetch,
          `${GITHUB_API}/repos/${OWNER}/${repo}/issues/${pr}/comments?per_page=100&page=${page}`,
          { headers: githubHeaders('lab-agent'), redirect: 'error' },
          cfg.timeoutMs ?? 15_000,
          'github comments',
        );
        if (res.status === 404) throw new LabToolError(`${repo}#${pr} was not found`);
        if (!res.ok) throw new LabToolError(`GitHub answered HTTP ${res.status} for ${repo}#${pr}'s comments`);
        const batch = (await res.json()) as Comment[];
        comments.push(...batch);
        if (batch.length < 100) break;
        if (page === 5) throw new LabToolError(`${repo}#${pr} has more than 500 comments: read the pull request on GitHub, because this tool would miss the newest`);
      }
      const touch = botComment(comments, '<!-- pr-touch -->');
      const plan = botComment(comments, '<!-- terraform-plan-comment -->');
      const parsed = touch ? touchJson(touch) : null;
      return {
        source: `${comments.length} comments on ${repo}#${pr} from GitHub; pr-touch comment ${touch ? 'found' : 'MISSING'}, plan comment ${plan ? 'found' : 'MISSING'}`,
        data: {
          touch: parsed,
          touchNote: touch ? (parsed ? null : 'the pr-touch comment has no readable JSON marker') : 'no pr-touch comment yet: CI has not run it for this head, so this says nothing about what the PR touches',
          touchText: touch ? capText(touch, 6000).text : null,
          plan: plan ? capText(plan, 6000).text : null,
        },
      };
    },
  };
}

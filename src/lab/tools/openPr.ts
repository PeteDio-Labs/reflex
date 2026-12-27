/**
 * open_pr: a thread's way to open a petedio-iac or petedio-media-iac PR under the desk App, so
 * Pedro can approve it (PET-1384). ⚠ It CHANGES SOMETHING: it opens a pull request.
 */
import { z } from 'zod';
import { fetchWithTimeout, LabToolError, type LabTool } from './types.js';
import type { CodexReviewConfig } from './codexReview.js';

export function openPrTool(cfg: CodexReviewConfig): LabTool {
  const input = z.object({
    repo: z.enum(['petedio-iac', 'petedio-media-iac']),
    branch: z.string().max(130).describe('A pushed pet-*, pdl-* or claude/* branch'),
    title: z.string().min(5).max(200),
    body: z.string().max(20_000).describe('The PR body. Include the Change: line when a PET item is on an open change'),
  });
  return {
    name: 'open_pr',
    readOnly: false,
    description:
      'Open a petedio-iac or petedio-media-iac pull request from a pushed branch, authored by the merge desk App, so Pedro can approve it on GitHub. ' +
      'Never open a PR in those two repositories any other way, and never approve one. Answers `opened` or `already-open` with the link.',
    input,
    async run(args: z.infer<typeof input>) {
      const url = new URL(cfg.url);
      url.pathname = '/v1/open-pr';
      const res = await fetchWithTimeout(
        cfg.fetch ?? fetch,
        url.toString(),
        { method: 'POST', headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' }, body: JSON.stringify(args), redirect: 'error' },
        cfg.timeoutMs ?? 60_000,
        'Reflex open-pr',
      );
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) throw new LabToolError(`Reflex answered HTTP ${res.status} with a body that is not JSON`);
      if (!res.ok) throw new LabToolError(`Reflex answered HTTP ${res.status}: ${String(body.detail ?? body.error ?? '').slice(0, 200)}`);
      return { source: `pete-bot /v1/open-pr for ${args.repo} ${args.branch}`, data: body };
    },
  };
}

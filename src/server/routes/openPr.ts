/**
 * /v1/open-pr — open one petedio-iac or petedio-media-iac PR as the desk App (PET-1384).
 *
 *   POST {"repo","branch","title","body"} → 201 opened, 200 already-open, 403 refused
 *
 * It takes the bearer /v1/codex-review takes, which lab-agent already holds, so it needs no new
 * secret. lab-agent's `open_pr` tool is the only intended caller.
 */
import type { Request, Response } from 'express';
import { z } from 'zod';
import { getDeskGithub } from '../../desk/index.js';
import type { GitHubApp } from '../../desk/github.js';
import { openPr } from '../../desk/open-pr.js';
import { logger } from '../../utils/index.js';
import { authorized } from './codexReview.js';

const Body = z.object({
  repo: z.string().max(60),
  branch: z.string().max(130),
  title: z.string().trim().min(5).max(200),
  body: z.string().max(20_000),
});

export function openPrHandler(source: () => GitHubApp | null = getDeskGithub) {
  return async function handler(req: Request, res: Response): Promise<void> {
    if (!authorized(req)) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    const parsed = Body.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'bad payload', detail: parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`) });
      return;
    }
    const github = source();
    if (!github) {
      res.status(503).json({ error: 'desk_off', detail: 'the merge desk is off or misconfigured' });
      return;
    }
    const { repo, branch } = parsed.data;
    try {
      const out = await openPr(github, parsed.data);
      // Log which branch and what happened, never the title or body.
      logger.info(`/v1/open-pr ${repo} ${branch}: ${out.kind}`);
      if (out.kind === 'refused') res.status(403).json({ error: 'refused', detail: out.reason });
      else res.status(out.kind === 'opened' ? 201 : 200).json({ ok: true, repo, ...out });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      logger.error(`/v1/open-pr ${repo} ${branch}: ${detail}`);
      res.status(502).json({ error: 'github_failed', detail: detail.slice(0, 300) });
    }
  };
}

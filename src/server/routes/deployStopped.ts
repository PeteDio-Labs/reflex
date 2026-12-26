/**
 * POST /v1/deploy-stopped: a deploy workflow says its own run failed, for a repository no GitHub App here can
 * read (Pedro, 2026-12-26).
 *
 * The bearer is GitHub's OIDC token for that run, so no secret is stored or handed out. GitHub signs it, and
 * every word of the DM comes from its claims: the request body is never read. A caller outside the list, another
 * branch or another audience gets 401.
 */
import { createPublicKey, verify, type JsonWebKey } from 'node:crypto';
import type { Request, Response } from 'express';
import type { Alert } from '../../jobs/alert.js';
import { logger } from '../../utils/index.js';

const ISSUER = 'https://token.actions.githubusercontent.com';
export const AUDIENCE = 'reflex-deploy-stopped';
export const REPORTING_REPOS: ReadonlySet<string> = new Set(['PeteDio-Labs/hippocampus', 'PeteDio-Labs/medulla']);

export interface RunClaims {
  repository: string;
  run_id: string;
  ref: string;
}

type Keys = Array<JsonWebKey & { kid?: string }>;

const KEYS_TTL_MS = 10 * 60_000;

/** Keys kept ten minutes, so a stranger's forged tokens do not each cost a request to GitHub. */
export function cachedKeys(read: () => Promise<Keys> = () => githubKeys(), now: () => number = Date.now): () => Promise<Keys> {
  let held: { keys: Keys; at: number } | null = null;
  return async () => {
    if (!held || now() - held.at > KEYS_TTL_MS) held = { keys: await read(), at: now() };
    return held.keys;
  };
}

export async function githubKeys(fetchImpl: typeof fetch = fetch): Promise<Keys> {
  const res = await fetchImpl(`${ISSUER}/.well-known/jwks`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`GitHub's keys answered HTTP ${res.status}`);
  return ((await res.json()) as { keys: Keys }).keys;
}

const part = (s: string): Record<string, unknown> => JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as Record<string, unknown>;

/** The run's claims, or null for a token that is not a listed repository's `main` run. Throws when the keys cannot be read. */
export async function verifyRunToken(token: string, keys: () => Promise<Keys>, now: number): Promise<RunClaims | null> {
  const [h, p, sig, extra] = token.split('.');
  if (!h || !p || !sig || extra !== undefined) return null;
  let header: Record<string, unknown>;
  let c: Record<string, unknown>;
  try {
    header = part(h);
    c = part(p);
  } catch {
    return null;
  }
  if (!header || !c) return null;
  // Claims first, so a stranger's token never costs a key read.
  const seconds = now / 1000;
  if (header.alg !== 'RS256' || c.iss !== ISSUER || c.aud !== AUDIENCE) return null;
  if (typeof c.exp !== 'number' || c.exp < seconds || (typeof c.nbf === 'number' && c.nbf > seconds + 60)) return null;
  if (typeof c.repository !== 'string' || !REPORTING_REPOS.has(c.repository) || c.ref !== 'refs/heads/main') return null;
  if (typeof c.run_id !== 'string' || !/^\d+$/.test(c.run_id)) return null;
  const jwk = (await keys()).find((k) => k.kid === header.kid);
  if (!jwk) return null;
  const good = verify('RSA-SHA256', Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(sig, 'base64url'));
  return good ? { repository: c.repository, run_id: c.run_id, ref: c.ref } : null;
}

export function createDeployStoppedHandler(alert: ((a: Alert) => Promise<boolean>) | null, keys: () => Promise<Keys> = cachedKeys(), now: () => number = Date.now) {
  return async function handler(req: Request, res: Response): Promise<void> {
    if (!alert) {
      res.status(503).json({ error: 'off', detail: 'the hub bearer is unset' });
      return;
    }
    let run: RunClaims | null;
    try {
      run = await verifyRunToken((req.header('authorization') ?? '').replace(/^Bearer\s+/i, ''), keys, now());
    } catch (e) {
      logger.error(`/v1/deploy-stopped could not check a token: ${(e as Error).message.slice(0, 160)}`);
      res.status(502).json({ error: 'keys_unread' });
      return;
    }
    if (!run) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    const name = run.repository.split('/')[1]!;
    const sent = await alert({
      message: `A deploy stopped: ${name}. It may be partly applied. Open the run to see why.`,
      key: `deploy-stopped:${name}:${run.run_id}`,
      url: `https://github.com/${run.repository}/actions/runs/${run.run_id}`,
      // medulla's deploy installs pinned packages and fetches nothing from Galaxy.
      ansible: name === 'hippocampus',
    });
    res.status(sent ? 200 : 502).json({ ok: sent });
  };
}

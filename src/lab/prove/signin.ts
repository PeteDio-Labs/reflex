/** Sign-in: Authentik is ready, starts its login flow, and publishes the keys Cloudflare Access checks. It signs nobody in. */
import { fetchWithTimeout } from '../tools/types.js';
import { step, type Check, type Step } from './types.js';

export const AUTH = 'https://auth.pdlab.dev';

export function signinCheck(f: typeof fetch = fetch): Check {
  return async () => {
    const steps: Step[] = [];
    const get = (path: string) => fetchWithTimeout(f, `${AUTH}${path}`, {}, 10_000, 'Authentik');
    await step(steps, 'Authentik says it is ready', async () => {
      const res = await get('/-/health/ready/');
      return { ok: res.ok, saw: `HTTP ${res.status}` };
    });
    await step(steps, 'the login flow offers its first stage', async () => {
      // The page itself is a static shell. This is the call it makes to draw the sign-in form.
      const res = await get('/api/v3/flows/executor/default-authentication-flow/');
      const stage = res.ok ? String(((await res.json()) as { component?: string }).component ?? '') : '';
      return { ok: stage === 'ak-stage-identification', saw: `HTTP ${res.status}, stage ${stage || 'none'}` };
    });
    await step(steps, 'Cloudflare Access can read the signing keys', async () => {
      const res = await get('/application/o/cloudflare-access/jwks/');
      const keys = res.ok ? (((await res.json()) as { keys?: unknown[] }).keys?.length ?? 0) : 0;
      return { ok: keys > 0, saw: `HTTP ${res.status}, ${keys} keys` };
    });
    return steps;
  };
}

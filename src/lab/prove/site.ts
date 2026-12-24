/** pdlab.dev: the home page and every page in its own sitemap load for a visitor. It does not judge how they look. */
import { fetchWithTimeout } from '../tools/types.js';
import { step, type Check, type Step } from './types.js';

export const SITE = 'https://pdlab.dev';
/** More pages than the site has. Past it, the step fails instead of skipping the rest. */
export const MAX_PAGES = 100;

export function siteCheck(f: typeof fetch = fetch): Check {
  return async () => {
    const steps: Step[] = [];
    const get = async (url: string) => {
      const res = await fetchWithTimeout(f, url, {}, 10_000, 'pdlab.dev');
      return { status: res.status, ok: res.ok, body: await res.text() };
    };
    await step(steps, 'the home page loads with a title', async () => {
      const r = await get(`${SITE}/`);
      return { ok: r.ok && /<title>[^<]+<\/title>/i.test(r.body), saw: `HTTP ${r.status}, ${r.body.length} characters` };
    });
    await step(steps, 'every page in the sitemap loads with a heading', async () => {
      const map = await get(`${SITE}/sitemap.xml`);
      const all = [...map.body.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]!).filter((u) => u.startsWith(`${SITE}/`) && u !== `${SITE}/`);
      const bad: string[] = [];
      for (let i = 0; i < Math.min(all.length, MAX_PAGES); i += 8) {
        await Promise.all(
          all.slice(i, i + 8).map(async (url) => {
            const r = await get(url).catch(() => ({ status: 'no answer', ok: false, body: '' }));
            if (!r.ok || !/<h1[\s>]/i.test(r.body)) bad.push(`${new URL(url).pathname} ${r.status}`);
          }),
        );
      }
      const ok = all.length > 0 && all.length <= MAX_PAGES && bad.length === 0;
      return { ok, saw: `${all.length} pages listed, ${Math.min(all.length, MAX_PAGES)} read${bad.length ? `; failed: ${bad.join(', ').slice(0, 200)}` : ''}` };
    });
    return steps;
  };
}

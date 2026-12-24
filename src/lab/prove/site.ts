/** pdlab.dev: the home page and pages from its own sitemap load for a visitor. It does not judge how they look. */
import { fetchWithTimeout } from '../tools/types.js';
import { step, type Check, type Step } from './types.js';

export const SITE = 'https://pdlab.dev';
export const SAMPLE = 4;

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
    await step(steps, 'pages from the sitemap load', async () => {
      const map = await get(`${SITE}/sitemap.xml`);
      const all = [...map.body.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]!).filter((u) => u.startsWith(`${SITE}/`) && u !== `${SITE}/`);
      // Spread the sample across the list, so case studies are read and not only the first pages.
      const picked = all.filter((_, i) => i % Math.max(1, Math.floor(all.length / SAMPLE)) === 0).slice(0, SAMPLE);
      const bad: string[] = [];
      for (const url of picked) {
        const r = await get(url);
        if (!r.ok || !/<h1[\s>]/i.test(r.body)) bad.push(`${new URL(url).pathname} HTTP ${r.status}`);
      }
      return { ok: picked.length > 0 && bad.length === 0, saw: `${all.length} pages listed, ${picked.length} read${bad.length ? `; failed: ${bad.join(', ')}` : ', each with a heading'}` };
    });
    return steps;
  };
}

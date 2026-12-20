/**
 * The nightly tidy for Hippocampus (CHG-0005, Pedro's pick 2026-12-20: option C).
 *
 * It runs inside lab-agent on 237 so every model call goes through Thalamus on loopback and shows in its audit
 * log. It reads the journal and the last digest from LXC 253 over HTTP with the `tidy` token, asks the gateway for
 * a digest, and PUTs it back. It never edits or deletes a journal entry: the tidy token cannot. The service refuses
 * a digest that looks like a credential (422), so a bad model answer is not stored.
 *
 * ⚠ A QUIET NIGHT IS A COUNT, NOT A FAILURE, AND A FAILED RUN IS NEVER QUIET. The result says how many entries it
 * read; every failure throws and the schedule logs it at error level.
 */
import { gatewayAsk, type GatewaySettings } from '../clients/llmGateway.js';
import { fetchWithTimeout, LabToolError } from './tools/types.js';

export interface TidyConfig {
  baseUrl: string;
  tidyToken: string;
}

export interface TidyOutcome {
  entries: number;
  examined: number;
  wrote: boolean;
  reason: string;
}

const SYSTEM =
  "You tidy the working journal of an engineer's AI assistant. Write a short markdown digest for the next session: " +
  'what happened, what is open, what changed since the last digest. Use only what the entries say. ' +
  'Never invent a fact, and never repeat a credential. Under 400 words.';

const MAX_PROMPT_CHARS = 18_000;
const READ_LIMIT = 500;
const WRITTEN = /^Written (\d{4}-\d{2}-\d{2}T[0-9:.]+Z) from /m;

async function api(cfg: TidyConfig, method: 'GET' | 'PUT', path: string, f: typeof fetch, body?: unknown): Promise<Response> {
  const res = await fetchWithTimeout(
    f,
    new URL(path, cfg.baseUrl).toString(),
    {
      method,
      headers: { authorization: `Bearer ${cfg.tidyToken}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
    },
    15_000,
    'hippocampus',
  );
  if (res.status === 401 || res.status === 403) throw new LabToolError(`hippocampus refused the tidy token (HTTP ${res.status})`);
  return res;
}

export async function runHippocampusTidy(
  cfg: TidyConfig,
  gateway: GatewaySettings,
  opts: { fetch?: typeof fetch; now?: () => Date; timeoutMs?: number } = {},
): Promise<TidyOutcome> {
  const f = opts.fetch ?? fetch;
  const now = opts.now ?? (() => new Date());
  // Taken before the read, so an entry written while the model runs is after the stamp and the next pass sees it.
  const startedAt = now().toISOString();

  // The last digest says when the previous pass ran. A 404 means there has been none.
  const d = await api(cfg, 'GET', '/v1/digest', f);
  let since: string | null = null;
  if (d.status !== 404) {
    if (!d.ok) throw new Error(`hippocampus answered HTTP ${d.status} for the digest read`);
    since = WRITTEN.exec(await d.text())?.[1] ?? null;
  }

  const q = new URLSearchParams({ limit: String(READ_LIMIT) });
  if (since) q.set('since', since);
  const j = await api(cfg, 'GET', `/v1/journal?${q}`, f);
  if (!j.ok) throw new Error(`hippocampus answered HTTP ${j.status} for the journal read`);
  const body = (await j.json()) as { entries?: Array<{ at: string; text: string; tags?: string[] }>; examined?: number };
  if (!Array.isArray(body.entries)) throw new Error('hippocampus answered with no entries field');
  const examined = Number(body.examined ?? body.entries.length);
  if (body.entries.length === 0) return { entries: 0, examined, wrote: false, reason: `no entries since ${since ?? 'the start'}` };

  // Take entries oldest first while they fit. When the prompt cap or the read limit stops short, the digest is stamped
  // with the last entry it covers, so the next night continues from there and no entry is skipped for good.
  const picked: string[] = [];
  let used = 0;
  let last = '';
  for (const e of body.entries) {
    const line = `- ${e.at} [${(e.tags ?? []).join(',')}] ${String(e.text).replace(/\s+/g, ' ')}`;
    if (picked.length > 0 && used + line.length + 1 > MAX_PROMPT_CHARS) break;
    picked.push(line.slice(0, MAX_PROMPT_CHARS));
    used += line.length + 1;
    last = e.at;
  }
  const partial = picked.length < body.entries.length || body.entries.length >= READ_LIMIT;
  const lines = picked.join('\n');
  const text = (await gatewayAsk(gateway, { caller: 'hippocampus-tidy', provider: 'ollama', system: SYSTEM, prompt: `Journal entries:\n${lines}`, priority: 5, maxTokens: 1024 }, opts.timeoutMs ?? 120_000, f)).trim();
  if (!text) throw new Error('the gateway answered with no text, so no digest was written');

  const stamp = partial ? last : startedAt;
  const digest = `# Digest\n\nWritten ${stamp} from ${picked.length} entries.\n\n${text}\n`;
  const put = await api(cfg, 'PUT', '/v1/digest', f, { text: digest });
  if (put.status === 422) return { entries: picked.length, examined, wrote: false, reason: "the service refused the digest as credential-like, so nothing was written" };
  if (!put.ok) throw new Error(`hippocampus answered HTTP ${put.status} for the digest write`);
  return { entries: picked.length, examined, wrote: true, reason: partial ? `${picked.length} of ${body.entries.length} entries, the rest wait for the next pass` : `${picked.length} entries` };
}

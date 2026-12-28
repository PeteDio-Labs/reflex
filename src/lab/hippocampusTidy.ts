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
 *
 * ⚠ ONE PASS CATCHES UP. A busy day does not fit one prompt, so the entries go in batches and each batch updates
 * the digest of the one before. With one batch a night the digest fell further behind the journal every night.
 * What does not fit is counted in the digest itself.
 */
import { afterRender, gatewayAsk, type GatewaySettings } from '../clients/llmGateway.js';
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

// Thalamus refuses a prompt over 20,000 characters with a 400, so a batch and the digest it carries share that.
const MAX_PROMPT_CHARS = 14_000;
const MAX_CARRIED_CHARS = 5_000;
const MAX_LINE_CHARS = 600;
const MAX_BATCHES = 20;
// The service answers with the NEWEST entries up to this limit, oldest first.
const READ_LIMIT = 500;
/** Authors whose entries never reach a Qwen prompt or the digest (PET-1213), as in the hippocampus repo's tidy. */
const MODEL_AUTHORS = ['codex', 'qwen-code', 'desk'];
const DAY_MS = 86_400_000;
const WRITTEN = /^Written (\d{4}-\d{2}-\d{2}T[0-9:.]+Z) from /m;

interface Entry {
  at: string;
  text: string;
  tags?: string[];
  author?: string;
}

async function readEntries(cfg: TidyConfig, since: string | null, f: typeof fetch): Promise<{ entries: Entry[]; examined: number }> {
  const q = new URLSearchParams({ limit: String(READ_LIMIT) });
  if (since) q.set('since', since);
  const j = await api(cfg, 'GET', `/v1/journal?${q}`, f);
  if (!j.ok) throw new Error(`hippocampus answered HTTP ${j.status} for the journal read`);
  const body = (await j.json()) as { entries?: Entry[]; examined?: number };
  if (!Array.isArray(body.entries)) throw new Error('hippocampus answered with no entries field');
  return { entries: body.entries, examined: Number(body.examined ?? body.entries.length) };
}

const fromPeople = (e: Entry): boolean => !MODEL_AUTHORS.includes(e.author ?? '');

/** Splits lines into prompts that fit, oldest first. */
function toBatches(lines: string[]): string[][] {
  const batches: string[][] = [];
  let used = MAX_PROMPT_CHARS;
  for (const line of lines) {
    if (used + line.length + 1 > MAX_PROMPT_CHARS) {
      batches.push([]);
      used = 0;
    }
    batches[batches.length - 1]!.push(line);
    used += line.length + 1;
  }
  return batches;
}

/**
 * The newest `factcheck` journal entry, copied as written (PET-1164). The model never rewrites it, so a stale-note
 * list cannot be softened. A missing or old entry is stated: a quiet section would read as "nothing is stale".
 */
function factCheckSection(entries: Entry[], now: Date): string {
  const newest = entries.filter((e) => fromPeople(e) && e.tags?.includes('factcheck')).at(-1);
  if (!newest) {
    const where = entries.length >= READ_LIMIT ? `in the newest ${READ_LIMIT} journal entries` : 'in the journal';
    return `## Fact check\n\nNo fact check entry is ${where}, so nothing says whether the notes are true.\n`;
  }
  const ageDays = Math.floor((now.getTime() - new Date(newest.at).getTime()) / DAY_MS);
  const old = ageDays >= 2 ? ` The last fact check is ${ageDays} days old; the nightly run may have stopped.` : '';
  return `## Fact check\n\n${newest.text.replace(/\s+/g, ' ').trim()} (entry of ${newest.at}).${old}\n`;
}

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

  const read = await readEntries(cfg, since, f);
  const examined = read.examined;
  // The service's `since` is inclusive, so the entry the last digest ended on is dropped here.
  const fresh = read.entries.filter((e) => fromPeople(e) && (!since || e.at > since));
  if (fresh.length === 0) return { entries: 0, examined, wrote: false, reason: `no entries since ${since ?? 'the start'}` };

  const all = toBatches(fresh.map((e) => `- ${e.at} [${(e.tags ?? []).join(',')}] ${String(e.text).replace(/\s+/g, ' ')}`.slice(0, MAX_LINE_CHARS)));
  const batches = all.slice(-MAX_BATCHES);
  const covered = batches.reduce((n, b) => n + b.length, 0);
  let text = '';
  for (const batch of batches) {
    const soFar = text ? `Digest of the earlier entries, to update and keep under 400 words:\n${text.slice(0, MAX_CARRIED_CHARS)}\n\n` : '';
    text = (await afterRender(() => gatewayAsk(gateway, { caller: 'hippocampus-tidy', provider: 'ollama', system: SYSTEM, prompt: `${soFar}Journal entries:\n${batch.join('\n')}`, priority: 5, maxTokens: 1024 }, opts.timeoutMs ?? 120_000, f))).trim();
    if (!text) throw new Error('the gateway answered with no text, so no digest was written');
  }

  const left: string[] = [];
  if (covered < fresh.length) left.push(`${fresh.length - covered} older entries did not fit in this digest.`);
  if (read.entries.length >= READ_LIMIT) left.push(`The journal answered with its newest ${READ_LIMIT} entries only, so any older ones are not here.`);
  const note = left.length ? `\n\n> ${left.join(' ')}` : '';
  // The fact check entry can be older than the last digest, so it has its own read.
  const facts = factCheckSection((await readEntries(cfg, null, f)).entries, now());
  const digest = `# Digest\n\nWritten ${startedAt} from ${covered} entries.\n\n${text}${note}\n\n${facts}`;
  const put = await api(cfg, 'PUT', '/v1/digest', f, { text: digest });
  if (put.status === 422) return { entries: covered, examined, wrote: false, reason: 'the service refused the digest as credential-like, so nothing was written' };
  if (!put.ok) throw new Error(`hippocampus answered HTTP ${put.status} for the digest write`);
  return { entries: covered, examined, wrote: true, reason: `${covered} of ${fresh.length} entries in ${batches.length} batches` };
}

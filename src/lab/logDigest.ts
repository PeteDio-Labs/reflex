/**
 * The overnight log digest (PET-1151, CHG-0004, Pedro 2026-12-21).
 *
 * It reads error-level lines from Loki, folds the repeats into clusters IN CODE, asks the llm gateway (caller
 * `log-digest`) to describe the clusters, and PUTs the result as the Hippocampus note `proposals/log-digest`. It runs
 * in lab-agent on 237, so every model call is in Thalamus's audit log. It posts nothing to Discord.
 *
 * ⚠ THE MODEL NEVER SUPPLIES A NUMBER. Counts, hosts and first-seen times come from the table the code writes. The
 * model writes only a short reading of the table, and the table is always printed under it, so a wrong reading is
 * visible beside the facts it misreads.
 * ⚠ A QUIET NIGHT IS A COUNT, NOT A FAILURE. The first line says how many lines and streams were read. A Loki fault
 * throws, so a failed read never reads as "no errors".
 */
import { afterRender, gatewayAsk, type GatewaySettings } from '../clients/llmGateway.js';
import { queryRange, type LokiConfig } from './tools/loki.js';
import { fetchWithTimeout, LabToolError } from './tools/types.js';

export interface DigestConfig {
  baseUrl: string;
  tidyToken: string;
}

export interface DigestOutcome {
  lines: number;
  clusters: number;
  fresh: number;
  wrote: boolean;
  reason: string;
}

export const DIGEST_NOTE = 'log-digest';
const WINDOW_MINUTES = 1440;
const MAX_LINES = 5000;
const PROMPT_CLUSTERS = 25;
const TABLE_ROWS = 30;
/** The service caps a note near 20,000 characters, so the key list is bounded: 300 keys at 11 characters each. */
const MAX_KEYS = 300;
const KEYS = /^Keys: ([0-9a-f ]*)$/m;
const LEVELS = 'level=~"error|err|crit|alert|emerg"';

const SYSTEM =
  "You read a table of an engineer's overnight error logs, already counted. Write at most 90 words of plain text: which " +
  'problems repeat most, which are marked NEW, and whether any looks like an outage rather than noise. Use only the table. ' +
  'A line that says "Failed to start X" means service X is down on that host: name it. A kind with a count above 10 is ' +
  'a repeating fault, not an isolated incident. Never state a count the table does not show. Never invent a cause. No headings, no lists.';

export interface Cluster {
  key: string;
  host: string;
  unit: string;
  count: number;
  first: string;
  last: string;
  sample: string;
  fresh: boolean;
}

/** Strip what changes between repeats of the same message: numbers, hex ids, addresses and quoted names. */
export function normalize(line: string): string {
  return line
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '<ip>')
    .replace(/\b[0-9a-f]{7,}\b/gi, '<hex>')
    .replace(/\bveth\w+/g, '<veth>')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

/** A short stable id for a cluster, so tomorrow's run can tell which clusters it saw today. */
export function keyHash(host: string, unit: string, norm: string): string {
  return new Bun.CryptoHasher('sha256').update(`${host}|${unit}|${norm}`).digest('hex').slice(0, 10);
}

export function buildClusters(
  lines: Array<{ ts: string; host?: string; unit?: string; app?: string; line: string }>,
  seenBefore: ReadonlySet<string>,
  baseline = true,
): Cluster[] {
  const by = new Map<string, Cluster>();
  for (const l of lines) {
    const host = l.host ?? '?';
    const unit = l.unit ?? l.app ?? '?';
    const norm = normalize(l.line);
    const key = keyHash(host, unit, norm);
    const at = new Date(Number(BigInt(l.ts) / 1_000_000n)).toISOString();
    const c = by.get(key);
    if (c) {
      c.count++;
      if (at < c.first) c.first = at;
      if (at > c.last) c.last = at;
    } else {
      by.set(key, { key, host, unit, count: 1, first: at, last: at, sample: l.line.replace(/\s+/g, ' ').slice(0, 160), fresh: baseline && !seenBefore.has(key) });
    }
  }
  return [...by.values()].sort((a, b) => b.count - a.count);
}

/**
 * Qwen sometimes answers with its reasoning, or is cut off mid-sentence. Keep a clean answer and return null for the rest,
 * so the caller can retry and then say plainly that there is no reading.
 */
export function cleanReading(text: string): string | null {
  let t = text.replace(/<think>[\s\S]*?<\/think>/g, '');
  if (t.includes('</think>')) t = t.slice(t.lastIndexOf('</think>') + 8);
  if (t.includes('<think>')) return null;
  t = t.trim();
  if (!t || /^(hmm|okay|ok,|let me|the user|first,|i need|looking at)/i.test(t)) return null;
  return /[.!?"')]$/.test(t) ? t : null;
}

/** At most this many services are named; the rest are counted, so one-off noise on many hosts stays one entry. */
const MAX_SERVICES = 8;

/**
 * Services the logs say failed to start, found by code so a missed line in Qwen's reading cannot hide one. A service that
 * failed on several hosts is one entry, named by its total and its hosts (up to 3), most failures first.
 */
export function failedServices(clusters: Cluster[]): string[] {
  const by = new Map<string, { total: number; hosts: Map<string, number> }>();
  for (const c of clusters) {
    const m = /Failed to start ([\w@.-]+\.service)/.exec(c.sample);
    if (!m) continue;
    const e = by.get(m[1]!) ?? { total: 0, hosts: new Map<string, number>() };
    e.total += c.count;
    e.hosts.set(c.host, (e.hosts.get(c.host) ?? 0) + c.count);
    by.set(m[1]!, e);
  }
  const all = [...by.entries()].sort((x, y) => y[1].total - x[1].total).map(([name, e]) => {
    const hosts = [...e.hosts.entries()].sort((x, y) => y[1] - x[1]);
    return hosts.length <= 3 ? `${name} on ${hosts.map(([h, n]) => `${h} (${n})`).join(', ')}` : `${name} on ${hosts.length} hosts (${e.total})`;
  });
  return all.length > MAX_SERVICES ? [...all.slice(0, MAX_SERVICES), `${all.length - MAX_SERVICES} more services`] : all;
}

/** MM-DD HH:MM from an ISO time, so a window that crosses midnight reads in order. */
const stamp = (iso: string): string => `${iso.slice(5, 10)} ${iso.slice(11, 16)}`;

const row = (c: Cluster): string => `| ${c.count} | ${c.fresh ? 'NEW' : ''} | ${c.host} | ${c.unit} | ${stamp(c.first)} to ${stamp(c.last)}Z | ${c.sample.replace(/\|/g, '/')} |`;

export async function runLogDigest(
  cfg: DigestConfig,
  loki: LokiConfig,
  gateway: GatewaySettings,
  opts: { fetch?: typeof fetch; now?: () => Date; timeoutMs?: number } = {},
): Promise<DigestOutcome> {
  const f = opts.fetch ?? fetch;
  const now = opts.now ?? (() => new Date());
  const url = new URL(`/v1/notes/proposals/${DIGEST_NOTE}`, cfg.baseUrl).toString();
  const headers = { authorization: `Bearer ${cfg.tidyToken}` };

  // Yesterday's keys come from yesterday's note. A 404 means there was none, so everything is NEW on a first run.
  const prev = await fetchWithTimeout(f, url, { method: 'GET', headers, redirect: 'error' }, 15_000, 'hippocampus');
  if (prev.status === 401 || prev.status === 403) throw new LabToolError(`hippocampus refused the tidy token (HTTP ${prev.status})`);
  if (!prev.ok && prev.status !== 404) throw new Error(`hippocampus answered HTTP ${prev.status} for the previous digest`);
  const baseline = prev.ok;
  const seen = new Set((baseline ? (KEYS.exec(await prev.text())?.[1] ?? '') : '').split(' ').filter(Boolean));

  const { lines, streams } = await queryRange({ ...loki, fetch: loki.fetch ?? f }, `{job=~".+", ${LEVELS}}`, WINDOW_MINUTES, MAX_LINES);
  // With no earlier digest nothing is known to be new, so nothing is marked NEW.
  const clusters = buildClusters(lines, seen, baseline);
  const fresh = clusters.filter((c) => c.fresh).length;
  const hosts = new Set(clusters.map((c) => c.host)).size;
  const capped = lines.length >= MAX_LINES;
  const head = `Log digest ${now().toISOString().slice(0, 10)}: ${lines.length} error lines in ${clusters.length} kinds on ${hosts} hosts, ${baseline ? `${fresh} new` : 'no earlier digest to compare'} (read ${streams} streams, last ${WINDOW_MINUTES / 60} h${capped ? `, capped at ${MAX_LINES}` : ''}).`;

  let reading = 'No error-level lines in the window.';
  if (clusters.length > 0) {
    const table = clusters.slice(0, PROMPT_CLUSTERS).map(row).join('\n');
    let clean: string | null = null;
    // One retry: the same prompt sometimes comes back as reasoning text. A gateway fault still throws.
    for (let attempt = 0; attempt < 2 && clean === null; attempt++) {
      const raw = await afterRender(() => gatewayAsk(gateway, { caller: 'log-digest', provider: 'ollama', system: SYSTEM, prompt: `Counted error log kinds, most frequent first:\n${table}`, priority: 5, maxTokens: 400 }, opts.timeoutMs ?? 120_000, f));
      if (!raw.trim()) throw new Error('the gateway answered with no text, so no log digest was written');
      clean = cleanReading(raw);
    }
    reading = clean ?? 'No reading: both Qwen answers were reasoning text or cut off, so only the table is trustworthy.';
  }
  const down = failedServices(clusters);

  const table = clusters.slice(0, TABLE_ROWS).map(row).join('\n');
  const text =
    `# ${head}\n\n${down.length ? `Services that failed to start (counted by code): ${down.join(', ')}.\n\n` : ''}Qwen's reading of the table (Claude has not reviewed it):\n\n${reading}\n\n` +
    (clusters.length ? `| Count | New | Host | Unit | Window | Sample |\n|---|---|---|---|---|---|\n${table}\n${clusters.length > TABLE_ROWS ? `\n${clusters.length - TABLE_ROWS} more kinds not shown.\n` : ''}\n` : '') +
    `Keys: ${clusters.slice(0, MAX_KEYS).map((c) => c.key).join(' ')}\n`;
  const put = await fetchWithTimeout(f, url, { method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ text }), redirect: 'error' }, 15_000, 'hippocampus');
  if (put.status === 422) return { lines: lines.length, clusters: clusters.length, fresh, wrote: false, reason: 'the service refused the digest as credential-like, so nothing was written' };
  if (!put.ok) throw new Error(`hippocampus answered HTTP ${put.status} for the digest write`);
  return { lines: lines.length, clusters: clusters.length, fresh, wrote: true, reason: head };
}

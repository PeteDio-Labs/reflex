/**
 * Hippocampus tools (PET-1158, PET-1162, CHG-0005): Claude's journal and the caught-up digest, on LXC 253.
 *
 *   journal_append  write one entry (the only write; the `write` tier)
 *   journal_read    the newest entries, newest first
 *   catch_up        the digest plus the newest entries: the first call of a session
 *
 * The lab MCP holds the `claude` token only. The service gives that caller the journal and the notes; the
 * `tidy` token never reaches this process. The token travels only to the Hippocampus host (`redirect: 'error'`).
 * Notes on Pedro are not read here: this slice reads the journal and the digest.
 *
 * ⚠ AN EMPTY JOURNAL IS A COUNT, NOT A FAILURE, AND A FAILED READ IS NEVER AN EMPTY ONE. `source` says how many
 * entries came back. The service skips torn lines and reports how many it examined, so the tool prints both.
 * A 422 from the service means the secret scrubber refused the text; the message says so without echoing it.
 */
import { z } from 'zod';
import { fetchWithTimeout, LabToolError, type LabTool } from './types.js';

export interface HippocampusConfig {
  /** Such as http://192.168.50.253:8530 */
  baseUrl: string;
  token: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export const MAX_ENTRIES = 50;
export const MAX_ENTRY_CHARS = 1500;
export const MAX_DIGEST_CHARS = 6000;

interface Entry {
  id: string;
  at: string;
  who: string;
  text: string;
  tags?: string[];
}

async function call(cfg: HippocampusConfig, method: 'GET' | 'POST', path: string, body?: unknown): Promise<Response> {
  const url = new URL(path, cfg.baseUrl);
  const headers: Record<string, string> = { authorization: `Bearer ${cfg.token}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetchWithTimeout(
    cfg.fetch ?? fetch,
    url.toString(),
    { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error' },
    cfg.timeoutMs ?? 10_000,
    'hippocampus',
  );
  if (res.status === 401 || res.status === 403) throw new LabToolError(`hippocampus refused the token (HTTP ${res.status})`);
  return res;
}

async function readEntries(cfg: HippocampusConfig, limit: number, since?: string): Promise<{ entries: Entry[]; examined: number }> {
  const q = new URLSearchParams({ limit: String(limit) });
  if (since) q.set('since', since);
  const res = await call(cfg, 'GET', `/v1/journal?${q}`);
  if (!res.ok) throw new LabToolError(`hippocampus answered HTTP ${res.status} for the journal read`);
  let body: { entries?: Entry[]; examined?: number };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    throw new LabToolError('hippocampus answered with a journal body that is not JSON');
  }
  if (!Array.isArray(body.entries)) throw new LabToolError('hippocampus answered with no entries field');
  return { entries: body.entries, examined: Number(body.examined ?? body.entries.length) };
}

const shape = (e: Entry) => ({ id: e.id, at: e.at, who: e.who, tags: e.tags ?? [], text: String(e.text).slice(0, MAX_ENTRY_CHARS) });

export function journalReadTool(cfg: HippocampusConfig): LabTool {
  const input = z.object({
    limit: z.number().int().min(1).max(MAX_ENTRIES).optional(),
    since: z.string().datetime().optional().describe('An ISO time; only entries after it'),
  });
  return {
    name: 'journal_read',
    description:
      "Read Claude's journal on the Hippocampus box: the newest entries first. Use it to see what earlier sessions learned or decided. " +
      'The journal is append-only and holds no secrets.',
    input,
    async run({ limit, since }: z.infer<typeof input>) {
      const n = limit ?? 20;
      const r = await readEntries(cfg, n, since);
      return {
        source: `${r.entries.length} journal entries from hippocampus (service examined ${r.examined})`,
        data: { entries: [...r.entries].reverse().map(shape) },
      };
    },
  };
}

export function catchUpTool(cfg: HippocampusConfig): LabTool {
  const input = z.object({ limit: z.number().int().min(1).max(MAX_ENTRIES).optional() });
  return {
    name: 'catch_up',
    description:
      'Call this first in a session. It returns the nightly digest of what changed since the last session, if one exists, ' +
      'and the newest journal entries. An absent digest is stated, not hidden: the nightly tidy may not be running.',
    input,
    async run({ limit }: z.infer<typeof input>) {
      const r = await readEntries(cfg, limit ?? 10);
      const res = await call(cfg, 'GET', '/v1/digest');
      let digest: string | null;
      if (res.status === 404) digest = null;
      else if (!res.ok) throw new LabToolError(`hippocampus answered HTTP ${res.status} for the digest`);
      else digest = (await res.text()).slice(0, MAX_DIGEST_CHARS);
      return {
        source: `${digest === null ? 'no digest yet' : 'the digest'} and ${r.entries.length} journal entries from hippocampus (service examined ${r.examined})`,
        data: { digest, entries: [...r.entries].reverse().map(shape) },
      };
    },
  };
}

export function journalAppendTool(cfg: HippocampusConfig): LabTool {
  const input = z.object({
    text: z.string().min(1).max(4000),
    tags: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,23}$/)).max(8).optional(),
  });
  return {
    name: 'journal_append',
    readOnly: false,
    description:
      "Append one entry to Claude's journal on the Hippocampus box: a decision, a lesson or a state a later session needs. " +
      'Entries cannot be edited or deleted. Never put a secret, token or key in it; the service refuses text that looks like one. ' +
      'Do not record private facts about Pedro here; notes on Pedro have their own private area.',
    input,
    async run({ text, tags }: z.infer<typeof input>) {
      const res = await call(cfg, 'POST', '/v1/journal', { text, tags: tags ?? [] });
      if (res.status === 422) throw new LabToolError('hippocampus refused the entry: it looks like it holds a secret. Remove it and write what happened instead');
      if (res.status === 400) throw new LabToolError('hippocampus refused the entry as malformed (text 1-4000 characters, up to 8 lowercase tags)');
      if (res.status !== 201) throw new LabToolError(`hippocampus answered HTTP ${res.status} for the append`);
      let body: { id?: string; at?: string };
      try {
        body = (await res.json()) as typeof body;
      } catch {
        throw new LabToolError('hippocampus answered the append with a body that is not JSON');
      }
      if (!body.id) throw new LabToolError('hippocampus answered the append with no entry id, so the write is not confirmed');
      return { source: 'hippocampus POST /v1/journal', data: { id: body.id, at: body.at } };
    },
  };
}

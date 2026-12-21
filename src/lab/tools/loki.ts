/**
 * query_logs and trace_request: read-only access to the lab's logs in Loki (observability).
 *
 * WHY. A thread should check a deploy or a call through the logs, not through a Mac report.
 *
 * ⚠ THE CALLER NEVER WRITES LogQL. Each field is validated and the query is built here, so the
 * model cannot widen the stream selector, add a pipeline stage or change the time range. Time is
 * capped at 6 hours, lines at 200, and every line is cut and redacted (token-shaped strings
 * become [redacted]) before it leaves.
 *
 * ⚠ AN EMPTY RESULT IS NOT PROOF OF ABSENCE. `source` says which query ran, over how long, and
 * how many lines came back against the cap. A failed read throws, and never reads as "no lines".
 * Only warnings and above ship from most hosts, plus the paging units (see alloy-journal), so
 * "no INFO lines" can mean "not shipped".
 */
import { z } from 'zod';
import { redact } from '../../utils/redact.js';
import { fetchWithTimeout, LabToolError, type LabTool } from './types.js';

export const LOKI_MAX_MINUTES = 360;
export const LOKI_MAX_LINES = 200;
export const LOKI_LINE_CHARS = 400;
/** The tool output cap is 16 KiB. Stay under it here so the cut drops the OLDEST lines, never the newest. */
export const LOKI_RESULT_BYTES = 12 * 1024;

export interface LokiConfig {
  /** Such as http://192.168.50.240:3100 */
  baseUrl: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** Tests pin the clock. */
  now?: () => number;
}

const HOST = /^[a-z0-9][a-z0-9-]{0,39}$/;
const UNIT = /^[A-Za-z0-9@._-]{1,60}$/;
const LABEL = /^[a-z][a-z0-9_-]{0,29}$/;
export const REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

/** A string safe inside a LogQL double-quoted literal: printable ASCII, no quote or backslash tricks. */
function literal(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
const PRINTABLE = /^[\x20-\x7e]+$/;

export interface Line {
  ts: string;
  host?: string;
  unit?: string;
  level?: string;
  job?: string;
  stack?: string;
  app?: string;
  event?: string;
  line: string;
}

export async function queryRange(
  cfg: LokiConfig,
  logql: string,
  minutes: number,
  limit: number,
  window?: { startMs: number; endMs: number },
  /** Cut each line here. A caller that parses the line as JSON passes more than the log default. */
  lineChars = LOKI_LINE_CHARS,
  /** False leaves the line as Loki sent it, for a caller that parses it and redacts its own fields. */
  redactLines = true,
): Promise<{ lines: Line[]; streams: number }> {
  const end = window?.endMs ?? (cfg.now ?? Date.now)();
  const start = window?.startMs ?? end - minutes * 60_000;
  const url = new URL('/loki/api/v1/query_range', cfg.baseUrl);
  url.searchParams.set('query', logql);
  url.searchParams.set('start', `${start}000000`);
  url.searchParams.set('end', `${end}000000`);
  url.searchParams.set('limit', String(limit));
  url.searchParams.set('direction', 'backward');
  const res = await fetchWithTimeout(cfg.fetch ?? fetch, url.toString(), { method: 'GET', redirect: 'error' }, cfg.timeoutMs ?? 15_000, 'Loki');
  if (!res.ok) throw new LabToolError(`Loki answered HTTP ${res.status}`);
  let body: { status?: string; data?: { result?: { stream?: Record<string, string>; values?: [string, string][] }[] } };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    throw new LabToolError('Loki answered with a body that is not JSON');
  }
  if (body.status !== 'success' || !Array.isArray(body.data?.result)) throw new LabToolError('Loki answered without a success result');
  const lines: Line[] = [];
  for (const s of body.data.result) {
    for (const [ts, text] of s.values ?? []) {
      if (!/^\d{19}$/.test(String(ts))) throw new LabToolError('Loki returned a line with a timestamp that is not 19 digits');
      lines.push({ ts, host: s.stream?.host, unit: s.stream?.unit, level: s.stream?.level, job: s.stream?.job, stack: s.stream?.stack, app: s.stream?.app, event: s.stream?.event, line: (redactLines ? redact(String(text)) : String(text)).slice(0, lineChars) });
    }
  }
  lines.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  return { lines: lines.slice(-limit), streams: body.data.result.length };
}

/** Drop the oldest lines until the JSON fits the budget. Returns what fits and how many were dropped. */
export function fit(lines: Line[]): { kept: ReturnType<typeof shape>[]; dropped: number } {
  const all = lines.map(shape);
  let from = 0;
  let size = JSON.stringify(all).length;
  while (size > LOKI_RESULT_BYTES && from < all.length - 1) {
    size -= JSON.stringify(all[from]).length + 1;
    from++;
  }
  return { kept: all.slice(from), dropped: from };
}

const shape = (l: Line) => ({ at: new Date(Number(BigInt(l.ts) / 1_000_000n)).toISOString(), host: l.host, unit: l.unit, level: l.level, job: l.job, stack: l.stack, app: l.app, event: l.event, line: l.line });

export function queryLogsTool(cfg: LokiConfig): LabTool {
  const input = z.strictObject({
    host: z.string().regex(HOST, 'a host label such as media-dash-237').optional().describe('Host label, such as media-dash-237'),
    unit: z.string().regex(UNIT, 'a systemd unit such as pete-bot.service').optional().describe('systemd unit, such as pete-bot.service or llm-gateway.service'),
    stack: z.string().regex(LABEL, 'a stack label such as media').optional().describe('Group label: media covers the arr apps, qBittorrent, Plex, Seerr, Bazarr and tracerr'),
    app: z.string().regex(LABEL, 'an app label such as sonarr').optional().describe('App inside a stack, such as sonarr, radarr, prowlarr, qbittorrent, plex, bazarr, seerr or tracerr'),
    event: z.enum(['audit']).optional().describe('audit: tracerr write actions (who changed what)'),
    level: z.enum(['emerg', 'alert', 'crit', 'err', 'error', 'warning', 'notice', 'info', 'debug']).optional().describe('Level label: journal priorities, plus error from app log files'),
    text: z.string().min(2).max(100).regex(PRINTABLE, 'printable ASCII only').optional().describe('Lines must contain this text exactly'),
    request_id: z.string().regex(REQUEST_ID, 'a request ID such as 3f9a1c0b7d2e4a55').optional().describe('Lines for one request ID'),
    since_minutes: z.number().int().min(1).max(LOKI_MAX_MINUTES).optional().describe('How far back, default 30, at most 360'),
    limit: z.number().int().min(1).max(LOKI_MAX_LINES).optional().describe('Most lines, default 50, at most 200'),
  });
  return {
    name: 'query_logs',
    description:
      'Read recent log lines from Loki for one host, unit, level, text or request ID. Newest lines up to the limit (the oldest are dropped first if the result is too large), shown oldest first, cut to 400 characters and redacted. ' +
      'Give at least one of host, unit, stack, app, event, text or request_id. Media apps carry stack=media and app=<name>; tracerr write actions carry event=audit. Most hosts ship only warnings and above plus paging units, so an empty result does not prove nothing happened: read `source` for what was examined.',
    input,
    async run(i: z.infer<typeof input>) {
      if (!i.host && !i.unit && !i.stack && !i.app && !i.event && !i.text && !i.request_id) throw new LabToolError('give at least one of host, unit, stack, app, event, text or request_id');
      // Loki matches the raw line, so a text that looks like a credential would let a caller guess one a character at a time.
      if (i.text && redact(i.text) !== i.text) throw new LabToolError('text looks like a credential; search for the surrounding words instead');
      const sel = ['job=~".+"'];
      if (i.host) sel.push(`host="${i.host}"`);
      if (i.unit) sel.push(`unit="${literal(i.unit)}"`);
      if (i.stack) sel.push(`stack="${i.stack}"`);
      if (i.app) sel.push(`app="${i.app}"`);
      if (i.event) sel.push(`event="${i.event}"`);
      if (i.level) sel.push(`level="${i.level}"`);
      let logql = `{${sel.join(', ')}}`;
      if (i.text) logql += ` |= "${literal(i.text)}"`;
      if (i.request_id) logql += ` |= "${i.request_id}"`;
      const minutes = i.since_minutes ?? 30;
      const limit = i.limit ?? 50;
      const { lines, streams } = await queryRange(cfg, logql, minutes, limit);
      const { kept, dropped } = fit(lines);
      return {
        source: `Loki query_range: ${lines.length} line(s) from ${streams} stream(s) over the last ${minutes} min, limit ${limit}${lines.length >= limit ? ' (limit reached: older lines exist)' : ''}${dropped ? `; ${dropped} oldest line(s) dropped to fit ${LOKI_RESULT_BYTES} bytes` : ''}; selector ${logql}; streams without a job label are not searched`,
        data: { lines: kept },
      };
    },
  };
}

export function traceRequestTool(cfg: LokiConfig): LabTool {
  const input = z.strictObject({
    request_id: z.string().regex(REQUEST_ID, 'a request ID such as 3f9a1c0b7d2e4a55').describe('The request ID from an alert, a Discord error or an X-Request-ID header'),
    since_minutes: z.number().int().min(1).max(LOKI_MAX_MINUTES).optional().describe('How far back, default 60, at most 360'),
  });
  return {
    name: 'trace_request',
    description:
      'Follow one request ID across every host and service in Loki, oldest first: which hosts and units logged it, then the lines. ' +
      'Each service logs the ID only if it has the request-ID support (Reflex, Pulse and Thalamus, which stores it as traceId with the lanes it tried as hops, so a model call shows its lane and tokens). A missing hop can mean the service does not log it yet, or only ships warnings.',
    input,
    async run(i: z.infer<typeof input>) {
      const minutes = i.since_minutes ?? 60;
      const { lines, streams } = await queryRange(cfg, `{job=~".+"} |= "${i.request_id}"`, minutes, LOKI_MAX_LINES);
      const hops = [...new Set(lines.map((l) => `${l.host ?? l.job ?? '?'}/${l.unit ?? l.job ?? '?'}`))];
      const { kept, dropped } = fit(lines);
      return {
        source: `Loki query_range for request ${i.request_id}: ${lines.length} line(s) from ${streams} stream(s) over the last ${minutes} min, limit ${LOKI_MAX_LINES}${lines.length >= LOKI_MAX_LINES ? ' (limit reached)' : ''}${dropped ? `; ${dropped} oldest line(s) dropped to fit ${LOKI_RESULT_BYTES} bytes` : ''}`,
        data: { requestId: i.request_id, hops, lines: kept },
      };
    },
  };
}

export const LOKI_MAX_HOURS = 24;
export const LOKI_COUNT_ROWS = 30;
const GROUPS = ['host', 'unit', 'level', 'app', 'stack', 'job'] as const;

/**
 * count_logs: how many lines, grouped by label, over up to 24 hours. It finds where the volume is
 * (warning spam) before you read lines with query_logs. The caller never writes LogQL: every filter is
 * validated, the grouping is an enum, and at most LOKI_COUNT_ROWS groups return, largest first.
 */
export function countLogsTool(cfg: LokiConfig): LabTool {
  const input = z.strictObject({
    host: z.string().regex(HOST, 'a host label such as media-dash-237').optional().describe('Host label, such as media-dash-237'),
    unit: z.string().regex(UNIT, 'a systemd unit such as pete-bot.service').optional().describe('systemd unit'),
    stack: z.string().regex(LABEL, 'a stack label such as media').optional().describe('Group label, such as media'),
    app: z.string().regex(LABEL, 'an app label such as sonarr').optional().describe('App inside a stack, such as sonarr'),
    level: z.enum(['emerg', 'alert', 'crit', 'err', 'error', 'warning', 'notice', 'info', 'debug']).optional().describe('Level label'),
    group_by: z.array(z.enum(GROUPS)).min(1).max(4).optional().describe('Labels to group by, default host and level'),
    since_hours: z.number().int().min(1).max(LOKI_MAX_HOURS).optional().describe('How far back, default 24, at most 24'),
  });
  return {
    name: 'count_logs',
    description:
      'Count log lines in Loki grouped by host, unit, level, app, stack or job over up to 24 hours, largest first (30 groups at most). ' +
      'Use it to find which services emit the most warnings or errors, then read the lines with query_logs. Most hosts ship only warnings and above, so a count is a volume of shipped lines, not of everything logged; read `source` for what was examined.',
    input,
    async run(i: z.infer<typeof input>) {
      const sel = ['job=~".+"'];
      if (i.host) sel.push(`host="${i.host}"`);
      if (i.unit) sel.push(`unit="${literal(i.unit)}"`);
      if (i.stack) sel.push(`stack="${i.stack}"`);
      if (i.app) sel.push(`app="${i.app}"`);
      if (i.level) sel.push(`level="${i.level}"`);
      const by = [...new Set(i.group_by ?? ['host', 'level'])];
      const hours = i.since_hours ?? LOKI_MAX_HOURS;
      const inner = `{${sel.join(', ')}}`;
      const logql = `sum by (${by.join(', ')}) (count_over_time(${inner}[${hours}h]))`;
      const url = new URL('/loki/api/v1/query', cfg.baseUrl);
      url.searchParams.set('query', logql);
      url.searchParams.set('time', String(Math.floor((cfg.now ?? Date.now)() / 1000)));
      const res = await fetchWithTimeout(cfg.fetch ?? fetch, url.toString(), { method: 'GET', redirect: 'error' }, cfg.timeoutMs ?? 30_000, 'Loki');
      if (!res.ok) throw new LabToolError(`Loki answered HTTP ${res.status}`);
      let body: { status?: string; data?: { result?: { metric?: Record<string, string>; value?: [number, string] }[] } };
      try {
        body = (await res.json()) as typeof body;
      } catch {
        throw new LabToolError('Loki answered with a body that is not JSON');
      }
      if (body.status !== 'success' || !Array.isArray(body.data?.result)) throw new LabToolError('Loki answered without a success result');
      const rows = body.data.result
        .map((r) => {
          const n = Number(r.value?.[1]);
          if (!Number.isFinite(n)) throw new LabToolError('Loki returned a count that is not a number');
          return { ...Object.fromEntries(by.map((k) => [k, r.metric?.[k] ?? '?'])), lines: Math.round(n) };
        })
        .sort((a, b) => b.lines - a.lines);
      const total = rows.reduce((n, r) => n + r.lines, 0);
      return {
        source: `Loki instant query over the last ${hours} h: ${rows.length} group(s) by ${by.join(', ')}, ${total} line(s) in all, ${Math.min(rows.length, LOKI_COUNT_ROWS)} shown, largest first; selector ${inner}; streams without a job label are not counted`,
        data: { groups: rows.slice(0, LOKI_COUNT_ROWS) },
      };
    },
  };
}

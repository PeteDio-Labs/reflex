/**
 * get_alert: look up one Reflex Discord message by the short ID it shows (AL-7K3F9). Kuma alerts
 * carry it in the embed footer. Every other DM (/v1/notify, the reports, the merge desk) ends with a
 * small `ref AL-XXXXX` line, and its record has kind `notify`, `report` or `desk`.
 *
 * Read-only. It reads the append-only alert log that Reflex writes on the same host; it
 * holds no credential and calls nothing. A missing log or an unknown ID is an error that says
 * what was read, never an empty answer that looks like "no such alert".
 *
 * The record holds the monitors, the probe's message (redacted by Reflex), the request ID,
 * and the time of each post or edit. Related logs and metrics around that time are the next step.
 */
import { open } from 'node:fs/promises';
import { z } from 'zod';
import { LabToolError, type LabTool } from './types.js';
import { fit, queryRange, REQUEST_ID, type LokiConfig } from './loki.js';

/** Read at most this much from the end of the log. */
export const ALERT_LOG_TAIL_BYTES = 4 * 1024 * 1024;
const MAX_EVENTS = 20;

const ID = /^AL-[0-9A-HJKMNP-TV-Z]{5}$/;

/** Logs wanted from this long before the first event to this long after the last. */
const LOGS_BEFORE_MS = 5 * 60_000;
const LOGS_AFTER_MS = 10 * 60_000;
const MAX_REQUEST_IDS = 3;
const RELATED_LINES = 60;
const RELATED_BYTES = 6 * 1024; // the events (up to 20) share the 16 KiB tool cap

export function alertTool(logPath: string, loki?: LokiConfig): LabTool {
  const input = z.object({
    // A plain string: the MCP schema builder supports no transforms. run() trims and upper-cases it.
    id: z.string().min(5).max(20).describe('The alert ID shown in the Discord message footer, such as AL-7K3F9'),
  });
  return {
    name: 'get_alert',
    description:
      'Look up one Reflex Discord message by the ID in its footer or its last `ref` line (AL-XXXXX): the kind (down, up, notify, report or desk), the sender or monitors, the probe message, the request ID and the time of each post or edit. ' +
      'The result says how many log lines it examined, so an unknown ID reads as not found, not as a quiet system.',
    input,
    async run({ id: raw }: z.infer<typeof input>) {
      // Crockford base32: read aloud or typed on a phone, I and L mean 1 and O means 0.
      const id = raw.trim().toUpperCase().replace(/^AL-(.*)$/, (_m, rest: string) => `AL-${rest.replace(/[IL]/g, '1').replace(/O/g, '0')}`);
      if (!ID.test(id)) throw new LabToolError('the ID must look like AL-7K3F9 (five characters, no I, L, O or U)');
      const events: unknown[] = [];
      const notes: string[] = [];
      let total = 0;
      // The live log first, then the one rotated generation. Only the live log must exist.
      for (const [i, path] of [logPath, `${logPath}.1`].entries()) {
        let tail: { lines: string[]; bytes: number; whole: boolean };
        try {
          tail = await readTail(path);
        } catch (err) {
          if (i === 0) throw new LabToolError(`the alert log ${path} cannot be read: ${(err as Error).message}`);
          notes.push('no rotated log');
          continue;
        }
        let unreadable = 0;
        for (const line of tail.lines) {
          try {
            const e = JSON.parse(line) as { id?: string };
            if (e.id === id) events.push(e);
          } catch {
            unreadable++;
          }
        }
        total += tail.lines.length;
        notes.push(`${tail.lines.length} lines from ${i === 0 ? 'the log' : 'the rotated log'} (${tail.whole ? 'all ' : 'last '}${tail.bytes} bytes, ${unreadable} unreadable)`);
      }
      const examined = `${total} log lines: ${notes.join('; ')}`;
      // The rotated log is read second and holds the older lines, so order by time before any cap.
      events.sort((a, b) => (Date.parse(String((a as { ts?: string }).ts)) || 0) - (Date.parse(String((b as { ts?: string }).ts)) || 0));
      if (events.length === 0) throw new LabToolError(`no alert ${id} in ${examined}`);
      // Each event carries the request ID in scope when it was posted. The same ID sits on the
      // journal lines Reflex wrote then, so it is the key for the logs of that request in Loki.
      const requestIds = [...new Set(events.map((e) => (e as { requestId?: string }).requestId).filter((v): v is string => typeof v === 'string'))];
      const related = await relatedLogs(loki, events, requestIds);
      return {
        source: `alert log: ${events.length} event(s) for ${id}, from ${examined}; related logs: ${related.note}`,
        data: { id, answer: answerOf(events), requestIds, events: events.slice(-MAX_EVENTS), relatedLogs: related.lines },
      };
    },
  };
}

/** The first recorded tap on this alert's buttons, or the plain words `no answer yet`. */
function answerOf(events: unknown[]): { action: string; at: string } | 'no answer yet' {
  for (const e of events as { kind?: string; action?: string; ts?: string }[]) {
    if (e.kind === 'answer' && typeof e.action === 'string') return { action: e.action, at: String(e.ts) };
  }
  return 'no answer yet';
}

/**
 * list_posts: what the Discord hub recently did, newest first, including what it did NOT post.
 * It answers "why did nothing ping me" and "what has been sent today". Read-only, from the same log.
 */
export function listPostsTool(logPath: string): LabTool {
  const input = z.object({
    kind: z.enum(['down', 'up', 'info', 'notify', 'report', 'desk', 'hub', 'answer']).optional().describe('Only this kind of event'),
    outcome: z.enum(['posted', 'repeat', 'recorded', 'failed']).optional().describe('Only hub events with this outcome: posted reached Discord, recorded and repeat did not'),
    limit: z.number().int().min(1).max(50).optional().describe('How many events, default 20'),
  });
  return {
    name: 'list_posts',
    description:
      'List recent Discord events from the central log, newest first: Kuma alerts, notify, reports, the desk and hub posts. ' +
      'Hub events also show severity and outcome, so a message that was recorded and not posted is visible. Look one up with get_alert and its AL- ID.',
    input,
    async run({ kind, outcome, limit }: z.infer<typeof input>) {
      let tail: { lines: string[]; bytes: number; whole: boolean };
      try {
        tail = await readTail(logPath);
      } catch (err) {
        throw new LabToolError(`the alert log ${logPath} cannot be read: ${(err as Error).message}`);
      }
      const events: { kind?: string; outcome?: string }[] = [];
      let unreadable = 0;
      for (const line of tail.lines) {
        try {
          events.push(JSON.parse(line) as { kind?: string; outcome?: string });
        } catch {
          unreadable++;
        }
      }
      const matched = events.filter((e) => (!kind || e.kind === kind) && (!outcome || e.outcome === outcome));
      const shown = matched.slice(-(limit ?? 20)).reverse();
      return {
        source: `alert log: ${tail.lines.length} lines (${tail.whole ? 'all ' : 'last '}${tail.bytes} bytes, ${unreadable} unreadable); ${matched.length} matched, ${shown.length} shown`,
        data: { events: shown },
      };
    },
  };
}

/** The last ALERT_LOG_TAIL_BYTES of a file as whole lines. Throws when the file cannot be read. */
async function readTail(path: string): Promise<{ lines: string[]; bytes: number; whole: boolean }> {
  const fh = await open(path, 'r');
  try {
    const size = (await fh.stat()).size;
    const start = Math.max(0, size - ALERT_LOG_TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await fh.read(buf, 0, buf.length, start);
    const lines = buf.subarray(0, bytesRead).toString('utf8').split('\n').filter((l) => l.length > 0);
    // A tail read can start mid-line: drop the first partial line.
    if (start > 0 && !(await startsOnLineBoundary(path, start))) lines.shift();
    return { lines, bytes: bytesRead, whole: start === 0 };
  } finally {
    await fh.close();
  }
}

/** True when the byte before `start` is a newline, so the first line of the tail is whole. */
async function startsOnLineBoundary(path: string, start: number): Promise<boolean> {
  const fh = await open(path, 'r');
  try {
    const b = Buffer.alloc(1);
    const { bytesRead } = await fh.read(b, 0, 1, start - 1);
    return bytesRead === 1 && b[0] === 0x0a;
  } finally {
    await fh.close();
  }
}

/** Loki lines that carry the alert's request IDs, from just before its first event to just after its last. Never throws. */
async function relatedLogs(loki: LokiConfig | undefined, events: unknown[], allIds: string[]): Promise<{ lines: unknown[]; note: string }> {
  // The log is a file: only an ID shaped like Reflex's own may reach a LogQL query.
  const requestIds = allIds.filter((r) => REQUEST_ID.test(r));
  if (!loki) return { lines: [], note: 'not queried (LAB_LOKI_URL is unset)' };
  if (requestIds.length === 0) return { lines: [], note: 'not queried (the alert has no request ID)' };
  const times = events.map((e) => Date.parse(String((e as { ts?: string }).ts))).filter((t) => Number.isFinite(t));
  if (times.length === 0) return { lines: [], note: 'not queried (no event has a readable time)' };
  const now = (loki.now ?? Date.now)();
  const startMs = Math.min(...times) - LOGS_BEFORE_MS;
  const endMs = Math.min(Math.max(...times) + LOGS_AFTER_MS, now);
  const ids = requestIds.slice(0, MAX_REQUEST_IDS);
  try {
    const results = await Promise.all(ids.map((rid) => queryRange(loki, `{job=~".+"} |= "${rid}"`, 0, RELATED_LINES, { startMs, endMs })));
    const all = results.flatMap((r) => r.lines);
    const streams = results.reduce((n, r) => n + r.streams, 0);
    all.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
    const { kept, dropped } = fit(all.slice(-RELATED_LINES));
    // Keep the whole result under the tool cap: the events and these lines share it.
    let size = JSON.stringify(kept).length;
    let from = 0;
    while (size > RELATED_BYTES && from < kept.length - 1) size -= JSON.stringify(kept[from++]).length + 1;
    const out = kept.slice(from);
    const skipped = requestIds.length - ids.length;
    return {
      lines: out,
      note: `${out.length} line(s) from ${streams} stream(s) for ${ids.length} request ID(s) between ${new Date(startMs).toISOString()} and ${new Date(endMs).toISOString()}${dropped + from ? `; ${dropped + from} oldest dropped to fit` : ''}${skipped > 0 ? `; ${skipped} more request ID(s) not queried` : ''}`,
    };
  } catch (err) {
    return { lines: [], note: `Loki query failed: ${(err as Error).message}` };
  }
}

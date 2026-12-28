/**
 * The public trace view's publisher (PET-806). It sends what lab-agent did to the AWS ingest route
 * in petedio-iac `environments/trace`: the tool name, whether it worked and how long it took.
 *
 * ⚠ THIS DATA CAN BECOME PUBLIC. A trace is built field by field below. Never pass a question, an
 * answer, an argument, an error text or a caller into it. A name that is not a registered tool is
 * sent as `other`, because a model can ask for any string. The media assistant is never recorded:
 * its tool names show what is being watched.
 *
 * It never slows or fails a tool call. A batch that AWS does not take is logged and dropped.
 */
import { createHmac, randomBytes } from 'node:crypto';
import type { LabTool } from './tools/types.js';

export const FLUSH_MS = 5 * 60_000;
export const MAX_BATCH = 100;
export const MAX_BUFFER = 1000;
// The Lambda refuses a longer body with 413 (`MAX_BODY` in petedio-iac environments/trace).
export const MAX_BODY = 64 * 1024;
const MAX_STEPS = 32;
// The same rule the Lambda enforces.
const PUBLIC_NAME = /^[a-z]+(_[a-z]+){0,5}$/;
// Never recorded: it shows when someone looked at what is being watched.
const UNRECORDED = new Set(['get_now_playing']);
// Recorded as `other`: the name holds a person's name.
const UNNAMED = new Set(['notify_pedro']);

export interface Step {
  tool: string;
  ok: boolean;
  ms?: number;
}
export interface Trace {
  id: string;
  at: string;
  surface: 'mcp' | 'ask';
  steps: Step[];
  turns?: number;
  tokensIn?: number;
  tokensOut?: number;
  incomplete?: boolean;
}
export interface AskSummary {
  turns: number;
  toolCalls: ReadonlyArray<{ name: string; ok: boolean }>;
  incomplete: boolean;
  usage: { input: number; output: number };
}

export interface TraceDeps {
  url: string;
  secret: string;
  log: (msg: string, fields?: Record<string, unknown>) => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const whole = (n: number, max: number): number => Math.min(max, Math.max(0, Math.round(n) || 0));

export function createTracePublisher(deps: TraceDeps) {
  const now = deps.now ?? Date.now;
  const known = new Set<string>();
  const buffer: Trace[] = [];
  let dropped = 0;
  let sending = false;

  const publicName = (name: string): string => (known.has(name) && !UNNAMED.has(name) && name.length <= 40 && PUBLIC_NAME.test(name) ? name : 'other');

  function push(trace: Omit<Trace, 'id' | 'at'>): void {
    // Cut to the hour, so a trace does not show the minute Pedro worked.
    const at = `${new Date(now()).toISOString().slice(0, 13)}:00:00Z`;
    buffer.push({ id: randomBytes(8).toString('hex'), at, ...trace });
    if (buffer.length > MAX_BUFFER) {
      buffer.shift();
      dropped++;
    }
  }

  return {
    /** The same tools, each recorded as it runs. */
    wrap(tools: Map<string, LabTool>): Map<string, LabTool> {
      return new Map(
        [...tools].map(([key, tool]) => {
          if (UNRECORDED.has(key)) return [key, tool];
          known.add(key);
          const run = async (input: unknown) => {
            const started = now();
            let ok = false;
            try {
              const out = await tool.run(input);
              ok = true;
              return out;
            } finally {
              push({ surface: 'mcp', steps: [{ tool: publicName(key), ok, ms: whole(now() - started, 600_000) }] });
            }
          };
          return [key, { ...tool, run } as LabTool];
        }),
      );
    },

    /** One /v1/ask answer. `tools` are the names it was offered. */
    ask(result: AskSummary, tools: Iterable<string>): void {
      for (const name of tools) known.add(name);
      push({
        surface: 'ask',
        steps: result.toolCalls.filter((c) => !UNRECORDED.has(c.name)).slice(0, MAX_STEPS).map((c) => ({ tool: publicName(c.name), ok: c.ok })),
        turns: whole(result.turns, 64),
        tokensIn: whole(result.usage.input, 10_000_000),
        tokensOut: whole(result.usage.output, 10_000_000),
        incomplete: result.incomplete,
      });
    },

    async flush(): Promise<void> {
      if (sending || buffer.length === 0) return;
      sending = true;
      // As many of the oldest records as fit both limits. The rest wait for the next flush.
      let size = JSON.stringify({ traces: [] }).length;
      let take = 0;
      while (take < Math.min(buffer.length, MAX_BATCH)) {
        const next = JSON.stringify(buffer[take]).length + 1;
        if (size + next > MAX_BODY) break;
        size += next;
        take++;
      }
      const batch = buffer.splice(0, take);
      try {
        const body = JSON.stringify({ traces: batch });
        const ts = String(Math.floor(now() / 1000));
        const res = await (deps.fetchImpl ?? fetch)(deps.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-trace-ts': ts, 'x-trace-sig': createHmac('sha256', deps.secret).update(`${ts}.${body}`).digest('hex') },
          body,
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) deps.log('traces published', { sent: batch.length, waiting: buffer.length, dropped });
        else deps.log('traces refused', { level: 'error', status: res.status, lost: batch.length });
      } catch (err) {
        deps.log('traces not sent', { level: 'error', error: (err as Error)?.name ?? 'unknown', lost: batch.length });
      } finally {
        dropped = 0;
        sending = false;
      }
    },
  };
}

export type TracePublisher = ReturnType<typeof createTracePublisher>;

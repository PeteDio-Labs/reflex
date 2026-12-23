/**
 * ask_claude and the batch pair (CHG-0012, PET-1191, PET-1194): the hosted Claude lanes, for a session that has no
 * route to 237. Every call goes through the model gateway, so it is queued, priced and audited under a caller name,
 * and it counts against the one monthly hosted cap (Pedro set $50 on 2026-12-21). The gateway refuses a call
 * once the cap is reached. A reply never trains a model (Pedro, 2026-12-21).
 *
 * ⚠ THE LIMITS LIVE HERE, IN ONE PLACE. ask_claude allows RATE_MAX calls an hour and MAX_IN_FLIGHT at a time in this
 * process. Prefer the batch pair for anything nobody waits on: it costs half. A prompt is refused, never cut.
 * The prompt and the reply are never logged here. Never send a secret.
 */
import { z } from 'zod';
import { GatewayAnswered, gatewayAsk, type GatewaySettings } from '../../clients/llmGateway.js';
import { readBatch, readUsage, submitBatch } from '../../clients/llmBatch.js';
import { LabToolError, type LabTool } from './types.js';

export const MAX_PROMPT_CHARS = 12_000;
export const MAX_SYSTEM_CHARS = 2_000;
export const MAX_REPLY_TOKENS = 2_048;
export const RATE_MAX = 30;
export const MAX_IN_FLIGHT = 2;
export const RATE_WINDOW_MS = 60 * 60 * 1000;
export const MAX_BATCH = 100;
// Batches a process may submit in an hour. The gateway's cap bounds the money; this bounds the count.
export const BATCH_RATE_MAX = 20;
const CALLER = 'mcp-ask-claude';
const BATCH_CALLER = 'mcp-claude-batch';
const TIMEOUT_MS = 120_000;
const PRIORITY = 7;
const PROVIDER = z.enum(['haiku', 'sonnet', 'opus']);

export interface AskClaudeOptions {
  now?: () => number;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

function failure(name: string, err: unknown): LabToolError {
  if (err instanceof LabToolError) return err;
  // The gateway's error body can echo the prompt, so a refused call reports its status and record only.
  if (err instanceof GatewayAnswered) return new LabToolError(`${name} failed: the gateway answered HTTP ${err.status}${err.result ? `, result ${err.result}` : ''}${err.detail ? `, ${err.detail}` : ''}`);
  return new LabToolError(`${name} failed: ${(err as Error).message}`);
}

export function askClaudeTool(gateway: GatewaySettings, opts: AskClaudeOptions = {}): LabTool {
  const now = opts.now ?? Date.now;
  const calls: number[] = [];
  let inFlight = 0;
  const input = z
    .object({
      provider: PROVIDER.default('haiku'),
      prompt: z.string().min(1).max(MAX_PROMPT_CHARS).regex(/\S/, 'the prompt is empty'),
      system: z.string().max(MAX_SYSTEM_CHARS).optional(),
      maxTokens: z.number().int().min(1).max(MAX_REPLY_TOKENS).optional(),
    })
    .strict();
  return {
    name: 'ask_claude',
    readOnly: false,
    description:
      'Send one prompt to a hosted Claude model through the model gateway, and get its text back. It spends the monthly API credits ' +
      '(a $50 cap shared by every caller), so use it for a judgment Qwen cannot make: haiku is cheapest, sonnet writes better, opus is for hard reasoning. ' +
      `The prompt may hold up to ${MAX_PROMPT_CHARS} characters. At most ${RATE_MAX} calls an hour and ${MAX_IN_FLIGHT} at a time. ` +
      'For work nobody waits on, use claude_batch_submit at half price. Claude has no tools and no memory here, so put everything it needs in the prompt. Never send a secret.',
    input,
    async run({ provider, prompt, system, maxTokens }: z.infer<typeof input>) {
      const t = now();
      while (calls.length && calls[0]! <= t - RATE_WINDOW_MS) calls.shift();
      if (inFlight >= MAX_IN_FLIGHT) throw new LabToolError(`ask_claude already has ${MAX_IN_FLIGHT} calls in flight; wait for one and ask again`);
      if (calls.length >= RATE_MAX) {
        const retryMin = Math.ceil((calls[0]! + RATE_WINDOW_MS - t) / 60_000);
        throw new LabToolError(`ask_claude is at its limit of ${RATE_MAX} calls an hour; try again in about ${retryMin} minutes`);
      }
      inFlight++;
      calls.push(t);
      try {
        const text = (await gatewayAsk(gateway, { caller: CALLER, provider, ...(system ? { system } : {}), prompt, priority: PRIORITY, maxTokens: maxTokens ?? 1024 }, opts.timeoutMs ?? TIMEOUT_MS, opts.fetch ?? fetch)).trim();
        if (!text) throw new LabToolError('the gateway answered with no text');
        return { source: `llm gateway /v1/ask, provider ${provider}, caller ${CALLER} (${calls.length} of ${RATE_MAX} calls this hour)`, data: { text } };
      } catch (err) {
        throw failure('ask_claude', err);
      } finally {
        inFlight--;
      }
    },
  };
}

export function claudeBatchSubmitTool(gateway: GatewaySettings, opts: AskClaudeOptions = {}): LabTool {
  const now = opts.now ?? Date.now;
  const submits: number[] = [];
  const input = z
    .object({
      provider: PROVIDER.default('haiku'),
      requests: z
        .array(
          z
            .object({
              id: z.string().regex(/^[\w-]{1,64}$/),
              prompt: z.string().min(1).max(MAX_PROMPT_CHARS).regex(/\S/, 'the prompt is empty'),
              system: z.string().max(MAX_SYSTEM_CHARS).optional(),
              maxTokens: z.number().int().min(1).max(MAX_REPLY_TOKENS).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(MAX_BATCH),
    })
    .strict();
  return {
    name: 'claude_batch_submit',
    readOnly: false,
    description:
      `Submit 1-${MAX_BATCH} prompts to a hosted Claude model as one batch, at half price. A batch finishes within 24 hours, usually much sooner. ` +
      'It returns a batchId: pass it to claude_batch_read later. The gateway holds the worst-case cost against the $50 monthly cap and refuses a batch that could pass it. ' +
      'Each request needs its own id, so you can match the answers. Never send a secret.',
    input,
    async run({ provider, requests }: z.infer<typeof input>) {
      const t = now();
      while (submits.length && submits[0]! <= t - RATE_WINDOW_MS) submits.shift();
      if (submits.length >= BATCH_RATE_MAX) throw new LabToolError(`claude_batch_submit is at its limit of ${BATCH_RATE_MAX} batches an hour; try again later`);
      submits.push(t);
      try {
        const r = (await submitBatch(gateway, BATCH_CALLER, provider, requests, opts.fetch ?? fetch)) as { batchId?: string; processing?: string };
        if (!r.batchId) throw new LabToolError('the gateway returned no batch id');
        return { source: `llm gateway /v1/batch, provider ${provider}, caller ${BATCH_CALLER}, ${requests.length} requests`, data: { batchId: r.batchId, status: r.processing ?? 'in_progress', provider } };
      } catch (err) {
        throw failure('claude_batch_submit', err);
      }
    },
  };
}

export function claudeBatchReadTool(gateway: GatewaySettings, opts: AskClaudeOptions = {}): LabTool {
  const input = z.object({ batchId: z.string().regex(/^\w[\w.-]{0,99}$/), provider: PROVIDER.default('haiku') }).strict();
  return {
    name: 'claude_batch_read',
    readOnly: false,
    description:
      'Read a batch from claude_batch_submit. While it runs, it returns the status and counts. Once it has ended, it returns each answer by request id. ' +
      'The cost is recorded on that one read, so a batch can be read to the end only once: save the answers. Pass the same provider you submitted with.',
    input,
    async run({ batchId, provider }: z.infer<typeof input>) {
      try {
        const r = (await readBatch(gateway, batchId, { caller: BATCH_CALLER, provider }, opts.fetch ?? fetch)) as { processing?: string; counts?: unknown; results?: Array<{ id: string; ok: boolean; text: string; error?: string }>; unreadableLines?: number };
        const results = r.results?.map(({ id, ok, text, error }) => ({ id, ok, text, ...(error ? { error } : {}) }));
        return { source: `llm gateway /v1/batch/${batchId}, caller ${BATCH_CALLER}${results ? `, ${results.length} results recorded` : ', still running'}`, data: { status: r.processing ?? 'unknown', counts: r.counts ?? {}, ...(results ? { results } : {}), ...(r.unreadableLines ? { unreadableLines: r.unreadableLines } : {}) } };
      } catch (err) {
        throw failure('claude_batch_read', err);
      }
    },
  };
}

/** What is left of the hosted cap this month (PET-1194), from the gateway's `GET /v1/usage`. It spends nothing. */
export function claudeUsageTool(gateway: GatewaySettings, opts: AskClaudeOptions = {}): LabTool {
  const input = z.object({}).strict();
  return {
    name: 'claude_usage',
    readOnly: true,
    description: "Read this month's hosted Claude spend through the model gateway: the cap, what is spent (a running batch counts) and what is left, in USD. It costs nothing.",
    input,
    async run() {
      try {
        const u = await readUsage(gateway, opts.fetch ?? fetch);
        return { source: `llm gateway /v1/usage for ${u.month}`, data: u };
      } catch (err) {
        throw failure('claude_usage', err);
      }
    },
  };
}

/**
 * ask_qwen (CHG-0005 follow-up): one prompt to Qwen, through the model gateway, for a session that has no LAN.
 *
 * A cloud thread reaches the lab MCP but not Ollama. This tool sends one prompt to `POST /v1/ask` with provider
 * `ollama`, so the call is queued and audited as caller `mcp-ask-qwen`. It never names a hosted lane, so it spends
 * no money, and it never falls back to Ollama direct: with no gateway the tool is not registered at all.
 *
 * ⚠ THE LIMITS LIVE HERE, IN ONE PLACE. At most RATE_MAX calls per RATE_WINDOW_MS and MAX_IN_FLIGHT calls in flight, counted
 * in this process. A refused call says why and when to retry. A prompt over MAX_PROMPT_CHARS is refused, never cut.
 * The prompt and the reply are never logged by this tool.
 */
import { z } from 'zod';
import { GatewayAnswered, gatewayAsk, type GatewaySettings, gatewayLater, isDeferred } from '../../clients/llmGateway.js';
import { LabToolError, type LabTool } from './types.js';

export const MAX_PROMPT_CHARS = 12_000;
// A call that pins a lane is a benchmark, and it may send a longer prompt to fill a context window. The gateway's own cap is 20,000.
export const MAX_BENCH_PROMPT_CHARS = 20_000;
export const MAX_SYSTEM_CHARS = 2_000;
export const MAX_REPLY_TOKENS = 1_024;
export const RATE_MAX = 60;
// Pedro's call on 2026-12-23: a higher limit for overnight experiments, until noon ET. It ends by itself.
export const BOOST_RATE_MAX = 300;
export const BOOST_UNTIL = Date.parse('2026-12-23T17:00:00Z');
// While the boost runs, a call that names no lane goes here: the laptop GPU is taken by model tests (PET-1072).
export const BOOST_LANE = '3060ti';
// One per Ollama lane the gateway round-robins over (LLM_OLLAMA_LANES), so parallel calls land on different GPUs.
export const MAX_IN_FLIGHT = 2;
export const RATE_WINDOW_MS = 60 * 60 * 1000;
const CALLER = 'mcp-ask-qwen';
// The gateway queues the call and runs it under its own deadline, so the wait here is longer.
const TIMEOUT_MS = 120_000;
// Low priority: an alert or a lab-agent answer goes first.
const PRIORITY = 8;

export interface AskQwenOptions {
  now?: () => number;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

function parseSchema(text: string): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new LabToolError('jsonSchema is not valid JSON');
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new LabToolError('jsonSchema must be a JSON object');
  return v as Record<string, unknown>;
}

export function askQwenTool(gateway: GatewaySettings, opts: AskQwenOptions = {}): LabTool {
  const now = opts.now ?? Date.now;
  const calls: number[] = [];
  let inFlight = 0;
  const input = z
    .object({
      // A regex, not a refine: the MCP kit builds a JSON Schema from the zod type and refuses a refine (ZodEffects) at startup.
      prompt: z.string().min(1).max(MAX_BENCH_PROMPT_CHARS).regex(/\S/, 'the prompt is empty'),
      system: z.string().max(MAX_SYSTEM_CHARS).optional(),
      maxTokens: z.number().int().min(1).max(MAX_REPLY_TOKENS).optional(),
      // Benchmarks: run on one named lane (3060ti, laptop) with no failover, and set the context window.
      lane: z.string().regex(/^[\w.-]{1,40}$/).optional(),
      numCtx: z.number().int().min(2048).max(32768).optional(),
      // A thalamus job class (PET-1074), and a JSON schema the reply is held to. The gateway caps the schema at 20 KB.
      job: z.enum(['cortex/fast', 'cortex/think', 'cortex/tools']).optional(),
      // Text, not an object: the MCP kit closes every object schema, which would advertise a schema that admits only {}.
      jsonSchema: z.string().max(20_000).optional(),
      // Queue the prompt and return a job id at once; read the answer with qwen_queue.
      later: z.boolean().optional(),
      // While the lab renders, borrow one card for this prompt instead of queueing it.
      now: z.boolean().optional(),
    })
    .strict();
  return {
    name: 'ask_qwen',
    // It queues an audited job on the lab GPUs, which changes something outside this process: the kit's `write` tier.
    readOnly: false,
    description:
      'Send one prompt to Qwen on the lab GPUs through the model gateway, and get its text back. Use it to hand a bounded, ' +
      `mechanical job to Qwen: draft, classify, summarize. The prompt may hold up to ${MAX_PROMPT_CHARS} characters. ` +
      `At most ${RATE_MAX} calls an hour (${BOOST_RATE_MAX} until ${new Date(BOOST_UNTIL).toISOString().slice(0, 16)}Z, when a call with no lane runs on ${BOOST_LANE}) and ${MAX_IN_FLIGHT} at a time; send them together to use every GPU. Qwen has no tools and no memory here, so put everything it needs in the prompt. ` +
      'Pass job to use a gateway class, and jsonSchema (a JSON Schema as text) to hold the reply to a schema. ' +
      'Pass later to queue the prompt and get a job id; while the lab renders, a prompt is queued either way. Read it with qwen_queue. ' +
      'Pass now only when the answer cannot wait for a render: it borrows one GPU back from the render, and the first such call takes about 30 seconds. ' +
      'Failed and timed-out calls count toward the limit. Review its answer before you act on it. Never send a secret.',
    input,
    async run({ prompt, system, maxTokens, lane, numCtx, job, jsonSchema, later, now: urgent }: z.infer<typeof input>) {
      const schema = jsonSchema === undefined ? undefined : parseSchema(jsonSchema);
      if (later && urgent) throw new LabToolError('pass now or later, not both');
      // cortex/fast defaults to a 4096 context, and Ollama cuts an oversize prompt without an error.
      const ctx = numCtx ?? (job === 'cortex/fast' && prompt.length + (system?.length ?? 0) > 6_000 ? 8192 : undefined);
      if (prompt.length > MAX_PROMPT_CHARS && !lane) throw new LabToolError(`the prompt is over ${MAX_PROMPT_CHARS} characters; pin a lane to send up to ${MAX_BENCH_PROMPT_CHARS}`);
      const t = now();
      while (calls.length && calls[0]! <= t - RATE_WINDOW_MS) calls.shift();
      if (inFlight >= MAX_IN_FLIGHT) throw new LabToolError(`ask_qwen already has ${MAX_IN_FLIGHT} calls in flight; wait for one and ask again`);
      const boost = t < BOOST_UNTIL;
      const rateMax = boost ? BOOST_RATE_MAX : RATE_MAX;
      const useLane = lane ?? (boost ? BOOST_LANE : undefined);
      if (calls.length >= rateMax) {
        // With more calls in the window than the limit (the boost just ended), room opens when enough of them age out.
        const retryMin = Math.ceil((calls[calls.length - rateMax]! + RATE_WINDOW_MS - t) / 60_000);
        throw new LabToolError(`ask_qwen is at its limit of ${rateMax} calls an hour; try again in about ${retryMin} minutes`);
      }
      inFlight++;
      calls.push(t);
      const call = { caller: CALLER, provider: 'ollama' as const, ...(system ? { system } : {}), prompt, priority: PRIORITY, maxTokens: maxTokens ?? 512, ...(useLane ? { lane: useLane } : {}), ...(ctx ? { numCtx: ctx } : {}), ...(job ? { job } : {}), ...(schema ? { jsonSchema: schema } : {}), ...(urgent ? { now: true } : {}) };
      const settings = job ? { ...gateway, jobs: 'all' as const } : gateway;
      const queue = async () => {
        const id = await gatewayLater(settings, { ...call, now: undefined }, opts.fetch ?? fetch); // a queued job is for later
        return { source: `llm gateway queue, caller ${CALLER}`, data: { queued: true, id } };
      };
      try {
        if (later) return await queue();
        let text: string;
        try {
          text = (await gatewayAsk(settings, call, opts.timeoutMs ?? TIMEOUT_MS, opts.fetch ?? fetch)).trim();
        } catch (err) {
          if (!isDeferred(err)) throw err;
          return await queue();
        }
        if (!text) throw new LabToolError('the gateway answered with no text');
        return { source: `llm gateway /v1/ask, provider ollama, caller ${CALLER} (${calls.length} of ${rateMax} calls this hour)`, data: { text } };
      } catch (err) {
        if (err instanceof LabToolError) throw err;
        // The gateway's error body can echo the prompt, so a refused call reports its status and record only.
        if (err instanceof GatewayAnswered) throw new LabToolError(`ask_qwen failed: the gateway answered HTTP ${err.status}${err.result ? `, result ${err.result}` : ''}${err.detail ? `, ${err.detail}` : ''}`);
        throw new LabToolError(`ask_qwen failed: ${(err as Error).message}`);
      } finally {
        inFlight--;
      }
    },
  };
}

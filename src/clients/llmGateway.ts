/**
 * Client for llm-gateway, the model gateway (PET-964). It sends one Ollama-shaped chat request to
 * `POST /v1/chat` and hands back the reply in Ollama's own shape, so callers keep their parsing.
 *
 * ⚠ ONE FALLBACK, AND ONLY ONE. A gateway that cannot be reached at all throws `GatewayUnreachable`,
 * and the caller may go direct to Ollama so an alert or a lab-agent answer still works. A gateway
 * that answers with an error does not fall back: that call was audited, and a second try direct
 * would run it twice off the record. Never log the token or a message's text.
 */

import { gatewayTraceHeaders } from '../utils/requestId.js';
export interface GatewaySettings {
  url: string;
  token: string;
  /** Callers that send a job class (PET-1074): names from `*_LLM_GATEWAY_JOBS`, or all of them. Absent means none. */
  jobs?: ReadonlySet<string> | 'all';
}

/** The job class and retry flag a call may add. The gateway applies them only for a caller the switch names. */
export interface JobHint {
  /** A thalamus class: `cortex/fast`, `cortex/think` or `cortex/tools`. */
  job?: 'cortex/fast' | 'cortex/think' | 'cortex/tools';
  /** Safe to run twice: the gateway retries once on a timeout. Set it only on a call with no side effects. */
  idempotent?: boolean;
}

/** True when the gateway refused a job field it does not know yet, so the call can go again without them. */
function refusedJobField(call: JobHint, body: string): boolean {
  return (call.job !== undefined || call.idempotent !== undefined) && /unknown field: (job|idempotent)\b/.test(body);
}

/** Drops the job fields unless the switch names this caller, so a caller moves over on its own. */
export function withJob<T extends JobHint & { caller: string }>(s: GatewaySettings, call: T): T {
  const on = s.jobs === 'all' || (s.jobs instanceof Set && s.jobs.has(call.caller));
  if (on) return call;
  const { job: _job, idempotent: _idem, ...rest } = call;
  return rest as T;
}

export class GatewayUnreachable extends Error {
  override name = 'GatewayUnreachable';
}

/** The gateway answered with an error status. The call is on its record, with `result` and `error` when the body carried them. */
export class GatewayAnswered extends Error {
  override name = 'GatewayAnswered';
  constructor(message: string, readonly status: number, readonly result: string | null, readonly detail: string | null) {
    super(message);
  }
}

function answered(status: number, text: string): GatewayAnswered {
  let rec: { result?: unknown; error?: unknown } = {};
  try {
    rec = ((JSON.parse(text) as { record?: typeof rec }).record ?? {}) as typeof rec;
  } catch {
    // Not JSON: the status and the first characters are all there is.
  }
  return new GatewayAnswered(`llm gateway answered HTTP ${status}: ${text.slice(0, 200)}`, status, typeof rec.result === 'string' ? rec.result : null, typeof rec.error === 'string' ? rec.error.slice(0, 200) : null);
}

/** How often, and for how long, a deferred job asks again. A render mode lasts at most 8 hours. */
const DEFERRED_EVERY_MS = 10 * 60_000;
const DEFERRED_TRIES = 60;

/** True for a call that render mode turned away. It ran nowhere, so it counts as no try and no answer. */
export function isDeferred(err: unknown): boolean {
  return err instanceof GatewayAnswered && err.status === 503 && !!err.detail?.startsWith('deferred:');
}

/**
 * For a scheduled job that can wait. While the lab is in render mode, the gateway turns a local call away with
 * `deferred:`, and this runs it again later. The wait lives in memory, so a restart drops it until the next schedule.
 */
export async function afterRender<T>(call: () => Promise<T>, wait: (ms: number) => Promise<unknown> = (ms) => Bun.sleep(ms)): Promise<T> {
  for (let tries = 0; ; tries++) {
    try {
      return await call();
    } catch (err) {
      if (!isDeferred(err) || tries >= DEFERRED_TRIES) throw err;
      await wait(DEFERRED_EVERY_MS);
    }
  }
}

export interface ChatCall extends JobHint {
  caller: string;
  messages: unknown[];
  tools?: unknown[];
  /** `json`, or a JSON schema the reply is held to. */
  format?: 'json' | Record<string, unknown>;
  numCtx?: number;
  maxTokens?: number;
  priority?: number;
  requestId?: string;
}

/** The part of Ollama's /api/chat reply the callers read. */
export interface OllamaLike {
  message: { content: string; tool_calls?: Array<{ function: { name: string; arguments: unknown } }> };
  done_reason?: string;
  /** A hosted model answered in place of the local one. */
  hosted?: boolean;
  prompt_eval_count?: number;
  eval_count?: number;
}

/** Off unless both values are set. A URL without a token is a half-seeded deploy, so it stays off. */
export function gatewayFromEnv(url: string | undefined, token: string | undefined, jobs: string | undefined = undefined): GatewaySettings | null {
  const u = (url ?? '').trim().replace(/\/+$/, '');
  const t = (token ?? '').trim();
  if (!/^https?:\/\//.test(u) || !t) return null;
  const names = (jobs ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  return { url: u, token: t, ...(names.includes('all') ? { jobs: 'all' as const } : names.length ? { jobs: new Set(names) } : {}) };
}

/** Connection errors raised before any byte of the request leaves: refused, unresolved or unroutable. */
const NEVER_SENT_CODES = new Set(['ConnectionRefused', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'FailedToOpenSocket']);
function neverSent(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } };
  return NEVER_SENT_CODES.has(e?.code ?? '') || NEVER_SENT_CODES.has(e?.cause?.code ?? '');
}

export async function gatewayChat(s: GatewaySettings, call: ChatCall, timeoutMs: number, signal?: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<OllamaLike> {
  const timeout = AbortSignal.timeout(timeoutMs);
  let res: Response;
  try {
    res = await fetchImpl(`${s.url}/v1/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${s.token}`, ...gatewayTraceHeaders() },
      body: JSON.stringify({ ...withJob(s, call), requestId: call.requestId ?? crypto.randomUUID() }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    // Only a failure that proves the request was never sent may fall back. A timeout, a reset or a closed socket
    // can follow a call the gateway already queued, and a direct retry would run it twice with one copy off the record.
    if ((err as Error).name === 'TimeoutError' || (err as Error).name === 'AbortError') throw new Error(`llm gateway gave no answer in ${timeoutMs} ms`);
    if (neverSent(err)) throw new GatewayUnreachable(`llm gateway unreachable: ${(err as Error).message}`);
    throw new Error(`llm gateway call failed after the request may have been sent: ${(err as Error).message}`);
  }
  const text = await res.text();
  // An older gateway refuses the job fields with a 400 before it runs anything, so one retry without them is safe.
  if (res.status === 400 && refusedJobField(call, text)) return gatewayChat(s, { ...call, job: undefined, idempotent: undefined }, timeoutMs, signal, fetchImpl);
  if (!res.ok) throw answered(res.status, text);
  let j: { text?: string; toolCalls?: OllamaLike['message']['tool_calls']; doneReason?: string | null; tokensIn?: number; tokensOut?: number; record?: { provider?: string } };
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error('llm gateway answered with a body that is not JSON');
  }
  return {
    message: { content: j.text ?? '', ...(j.toolCalls?.length ? { tool_calls: j.toolCalls } : {}) },
    ...(j.doneReason ? { done_reason: j.doneReason } : {}),
    ...(j.record?.provider && j.record.provider !== 'ollama' ? { hosted: true } : {}),
    prompt_eval_count: j.tokensIn ?? 0,
    eval_count: j.tokensOut ?? 0,
  };
}

export interface AskCall extends JobHint {
  caller: string;
  provider: 'ollama' | 'haiku' | 'sonnet' | 'opus';
  system?: string;
  prompt: string;
  maxTokens?: number;
  priority?: number;
  requestId?: string;
  /** Ollama only: run on this lane and no other (benchmarks). */
  lane?: string;
  /** Ollama only: the context window, 2048-32768. */
  numCtx?: number;
  /** Ollama only: a JSON schema the reply is held to. */
  jsonSchema?: Record<string, unknown>;
  /** Ollama only: while the lab renders, borrow one card for this call instead of deferring it. */
  now?: boolean;
}

/**
 * One prompt to `POST /v1/ask`, which can name a hosted lane. Returns the reply text. Every failure throws, and
 * none is `GatewayUnreachable`: this is itself a fallback call, so nothing falls back from it.
 */
export async function gatewayAsk(s: GatewaySettings, call: AskCall, timeoutMs: number, fetchImpl: typeof fetch = fetch): Promise<string> {
  return (await gatewayAskRecorded(s, call, timeoutMs, fetchImpl)).text;
}

/** `gatewayAsk` with the cost the gateway put on its record, or null when the record has none. */
export async function gatewayAskRecorded(s: GatewaySettings, call: AskCall, timeoutMs: number, fetchImpl: typeof fetch = fetch): Promise<{ text: string; costUsd: number | null }> {
  let res: Response;
  try {
    res = await fetchImpl(`${s.url}/v1/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${s.token}`, ...gatewayTraceHeaders() },
      body: JSON.stringify({ ...withJob(s, call), requestId: call.requestId ?? crypto.randomUUID() }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if ((err as Error).name === 'TimeoutError' || (err as Error).name === 'AbortError') throw new Error(`llm gateway gave no answer in ${timeoutMs} ms`);
    throw new Error(`llm gateway ask failed: ${(err as Error).message}`);
  }
  const text = await res.text();
  if (res.status === 400 && refusedJobField(call, text)) return gatewayAskRecorded(s, { ...call, job: undefined, idempotent: undefined }, timeoutMs, fetchImpl);
  if (!res.ok) throw answered(res.status, text);
  try {
    const j = JSON.parse(text) as { text?: unknown; record?: { costUsd?: unknown } };
    return { text: String(j.text ?? ''), costUsd: typeof j.record?.costUsd === 'number' ? j.record.costUsd : null };
  } catch {
    throw new Error('llm gateway answered with a body that is not JSON');
  }
}

/** `POST /v1/ask` with `later: true`: Thalamus queues the prompt and answers with a job id at once. */
export async function gatewayLater(s: GatewaySettings, call: AskCall, fetchImpl: typeof fetch = fetch): Promise<string> {
  const res = await fetchImpl(`${s.url}/v1/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${s.token}`, ...gatewayTraceHeaders() },
    body: JSON.stringify({ ...withJob(s, call), later: true }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (res.status !== 202) throw answered(res.status, text);
  return String((JSON.parse(text) as { id?: unknown }).id ?? '');
}

/** The jobs left for later, or one of them with its answer. */
export async function gatewayQueue(s: GatewaySettings, id?: string, fetchImpl: typeof fetch = fetch): Promise<unknown> {
  const res = await fetchImpl(`${s.url}/v1/queue${id ? `/${encodeURIComponent(id)}` : ''}`, { headers: { authorization: `Bearer ${s.token}` }, signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  if (!res.ok) throw answered(res.status, text);
  return JSON.parse(text);
}

/**
 * Client for llm-gateway, the model gateway (PET-964). It sends one Ollama-shaped chat request to
 * `POST /v1/chat` and hands back the reply in Ollama's own shape, so callers keep their parsing.
 *
 * ⚠ ONE FALLBACK, AND ONLY ONE. A gateway that cannot be reached at all throws `GatewayUnreachable`,
 * and the caller may go direct to Ollama so an alert or a lab-agent answer still works. A gateway
 * that answers with an error does not fall back: that call was audited, and a second try direct
 * would run it twice off the record. Never log the token or a message's text.
 */

import { outboundRequestIdHeaders } from '../utils/requestId.js';
import { traceHeaders } from '../utils/trace.js';
export interface GatewaySettings {
  url: string;
  token: string;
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

export interface ChatCall {
  caller: string;
  messages: unknown[];
  tools?: unknown[];
  format?: 'json';
  numCtx?: number;
  maxTokens?: number;
  priority?: number;
  requestId?: string;
}

/** The part of Ollama's /api/chat reply the callers read. */
export interface OllamaLike {
  message: { content: string; tool_calls?: Array<{ function: { name: string; arguments: unknown } }> };
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
}

/** Off unless both values are set. A URL without a token is a half-seeded deploy, so it stays off. */
export function gatewayFromEnv(url: string | undefined, token: string | undefined): GatewaySettings | null {
  const u = (url ?? '').trim().replace(/\/+$/, '');
  const t = (token ?? '').trim();
  if (!/^https?:\/\//.test(u) || !t) return null;
  return { url: u, token: t };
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
      headers: { 'content-type': 'application/json', authorization: `Bearer ${s.token}`, ...outboundRequestIdHeaders(), ...traceHeaders() },
      body: JSON.stringify({ ...call, requestId: call.requestId ?? crypto.randomUUID() }),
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
  if (!res.ok) throw answered(res.status, text);
  let j: { text?: string; toolCalls?: OllamaLike['message']['tool_calls']; doneReason?: string | null; tokensIn?: number; tokensOut?: number };
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error('llm gateway answered with a body that is not JSON');
  }
  return {
    message: { content: j.text ?? '', ...(j.toolCalls?.length ? { tool_calls: j.toolCalls } : {}) },
    ...(j.doneReason ? { done_reason: j.doneReason } : {}),
    prompt_eval_count: j.tokensIn ?? 0,
    eval_count: j.tokensOut ?? 0,
  };
}

export interface AskCall {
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
}

/**
 * One prompt to `POST /v1/ask`, which can name a hosted lane. Returns the reply text. Every failure throws, and
 * none is `GatewayUnreachable`: this is itself a fallback call, so nothing falls back from it.
 */
export async function gatewayAsk(s: GatewaySettings, call: AskCall, timeoutMs: number, fetchImpl: typeof fetch = fetch): Promise<string> {
  let res: Response;
  try {
    res = await fetchImpl(`${s.url}/v1/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${s.token}`, ...outboundRequestIdHeaders(), ...traceHeaders() },
      body: JSON.stringify({ ...call, requestId: call.requestId ?? crypto.randomUUID() }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if ((err as Error).name === 'TimeoutError' || (err as Error).name === 'AbortError') throw new Error(`llm gateway gave no answer in ${timeoutMs} ms`);
    throw new Error(`llm gateway ask failed: ${(err as Error).message}`);
  }
  const text = await res.text();
  if (!res.ok) throw answered(res.status, text);
  try {
    return String((JSON.parse(text) as { text?: unknown }).text ?? '');
  } catch {
    throw new Error('llm gateway answered with a body that is not JSON');
  }
}

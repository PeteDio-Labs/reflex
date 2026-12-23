/**
 * Client for the gateway's hosted batch lane (thalamus `POST /v1/batch` and `GET /v1/batch/<id>`, PET-1191).
 * A batch runs at half price and finishes within 24 hours, so it suits work nobody waits for. The cost is
 * recorded by the gateway, which holds it against the shared monthly cap. Never log a prompt or a reply.
 */
import { outboundRequestIdHeaders } from '../utils/requestId.js';
import type { GatewaySettings } from './llmGateway.js';

export interface BatchRequest {
  id: string;
  prompt: string;
  system?: string;
  maxTokens?: number;
}

async function call(s: GatewaySettings, path: string, init: RequestInit, timeoutMs: number, fetchImpl: typeof fetch): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchImpl(`${s.url}${path}`, { ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${s.token}`, ...outboundRequestIdHeaders() }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new Error(`llm gateway batch call failed: ${(err as Error).message}`);
  }
  const text = await res.text();
  let body: { error?: unknown } = {};
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    // Not JSON: report the status only.
  }
  // The gateway's batch errors are its own fixed sentences (cap, validation, Anthropic status) and never carry a prompt or a reply.
  if (!res.ok) throw new Error(`llm gateway answered HTTP ${res.status}${typeof body.error === 'string' ? `: ${body.error.slice(0, 200)}` : ''}`);
  return body;
}

export function submitBatch(s: GatewaySettings, caller: string, provider: 'haiku' | 'sonnet' | 'opus', requests: BatchRequest[], fetchImpl: typeof fetch = fetch): Promise<unknown> {
  return call(s, '/v1/batch', { method: 'POST', body: JSON.stringify({ caller, provider, requests }) }, 30_000, fetchImpl);
}

export function readBatch(s: GatewaySettings, id: string, hint: { caller: string; provider: string } | null, fetchImpl: typeof fetch = fetch): Promise<unknown> {
  const q = hint ? `?caller=${encodeURIComponent(hint.caller)}&provider=${encodeURIComponent(hint.provider)}` : '';
  return call(s, `/v1/batch/${encodeURIComponent(id)}${q}`, { method: 'GET' }, 45_000, fetchImpl);
}

export interface HostedUsage {
  month: string;
  capUsd: number;
  hostedSpendUsd: number;
  remainingUsd: number;
}

/** This month's hosted totals. A reply without the numbers is a failure, never a zero. */
export async function readUsage(s: GatewaySettings, fetchImpl: typeof fetch = fetch): Promise<HostedUsage> {
  const u = (await call(s, '/v1/usage', { method: 'GET' }, 15_000, fetchImpl)) as Partial<HostedUsage>;
  if (typeof u.month !== 'string' || ![u.capUsd, u.hostedSpendUsd, u.remainingUsd].every((n) => typeof n === 'number')) throw new Error('llm gateway usage reply has no totals');
  return u as HostedUsage;
}

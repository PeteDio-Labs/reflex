/**
 * Sends a case's replay prompts through llm-gateway (Thalamus) `/v1/chat` and combines the replies.
 * Two at a time, because Ollama serves one call at a time per GPU lane. Every call is on the gateway's record
 * as caller `review-replay`. The result holds Qwen's replies and verdicts only.
 */
import { gatewayChat, type GatewaySettings } from '../clients/llmGateway.js';
import { combineVerdicts, type CaseResult, type ReplayPrompt } from './split.js';

export interface CaseRun extends CaseResult {
  id: string;
  replies: string[];
}

export async function runCase(
  g: GatewaySettings,
  c: { id: string; prompts: ReplayPrompt[] },
  opts: { timeoutMs?: number; numCtx?: number; fetchImpl?: typeof fetch } = {},
): Promise<CaseRun> {
  const replies: string[] = new Array(c.prompts.length).fill('');
  let next = 0;
  const lane = async () => {
    for (let i = next++; i < c.prompts.length; i = next++) {
      const p = c.prompts[i]!;
      const r = await gatewayChat(
        g,
        { caller: 'review-replay', priority: 8, numCtx: opts.numCtx ?? 16384, maxTokens: 512, messages: [{ role: 'system', content: p.system }, { role: 'user', content: p.prompt }] },
        opts.timeoutMs ?? 300_000,
        undefined,
        opts.fetchImpl,
      );
      replies[i] = r.message.content;
    }
  };
  await Promise.all([lane(), lane()]);
  return { id: c.id, replies, ...combineVerdicts(replies) };
}

/**
 * Models: a question put through the Thalamus gateway comes back answered. It calls the gateway only,
 * never Ollama direct, so a gateway that is down cannot pass.
 */
import { gatewayChat, type GatewaySettings } from '../../clients/llmGateway.js';
import { step, type Check, type Step } from './types.js';

export const ASK = 'Reply with exactly one word: ready';

export function modelsCheck(gateway: GatewaySettings | null, numCtx: number, f: typeof fetch = fetch): Check {
  return async () => {
    if (!gateway) return { notRun: 'the llm gateway is not configured' };
    const steps: Step[] = [];
    await step(steps, 'a model answers through the gateway', async () => {
      const r = await gatewayChat(gateway, { caller: 'lab-agent', job: 'cortex/tools', messages: [{ role: 'user', content: ASK }], numCtx, maxTokens: 20 }, 60_000, undefined, f);
      const text = String(r.message.content ?? '');
      return { ok: /^\W*ready\W*$/i.test(text), saw: `${text.length} characters back, ${r.eval_count ?? 0} tokens out` };
    });
    return steps;
  };
}

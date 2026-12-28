/** qwen_queue (PET-1383): the Qwen jobs left for later on the model gateway, or one of them with its answer. */
import { z } from 'zod';
import { gatewayQueue, type GatewaySettings } from '../../clients/llmGateway.js';
import { LabToolError, type LabTool } from './types.js';

export function qwenQueueTool(gateway: GatewaySettings, opts: { fetch?: typeof fetch } = {}): LabTool {
  const input = z.object({ id: z.string().regex(/^[0-9a-f-]{36}$/).optional() }).strict();
  return {
    name: 'qwen_queue',
    description:
      'List the Qwen jobs left for later (waiting, running, done or failed), or pass id to read one, with its answer once it is done. ' +
      'Queue a job with ask_qwen and later: true. An answer is kept for a day.',
    input,
    async run({ id }: z.infer<typeof input>) {
      try {
        return { source: `llm gateway /v1/queue${id ? '/<id>' : ''}`, data: await gatewayQueue(gateway, id, opts.fetch ?? fetch) };
      } catch (err) {
        throw new LabToolError(`qwen_queue failed: ${(err as Error).message.slice(0, 200)}`);
      }
    },
  };
}

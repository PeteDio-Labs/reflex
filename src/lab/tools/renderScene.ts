/**
 * render_scene (PET-1174): queue one public scene spec for the renderer on Pete-AI. It renders nothing
 * itself and reads no free text. main.ts offers it only while the render queue is on.
 */
import { z } from 'zod';
import { PublicSpec } from '../machine/sceneSpec.js';
import { RENDER_QUEUE_MAX, type RenderQueue } from '../renderQueue.js';
import { LabToolError, type LabTool } from './types.js';

export function renderSceneTool(queue: RenderQueue): LabTool {
  // A record, not PublicSpec: the MCP kit builds a JSON Schema from the type and refuses a refine.
  const input = z.strictObject({ spec: z.record(z.string(), z.unknown()).describe('A public-tier scene spec from lab-scene or the scene skill') });
  return {
    name: 'render_scene',
    readOnly: false,
    description:
      'Queue a public scene spec for the 3D renderer on Pete-AI. It answers with a job id at once; the render runs later, when the GPU is free, ' +
      `and its files stay on Pete-AI. The queue holds ${RENDER_QUEUE_MAX} jobs and a restart empties it.`,
    input,
    async run({ spec }: z.infer<typeof input>) {
      // No detail from the parser: it would echo the caller's text.
      if (!PublicSpec.safeParse(spec).success) throw new LabToolError('the spec is not a valid public scene spec, so nothing was queued');
      const job = queue.add(spec);
      if (!job) throw new LabToolError(`the render queue already holds ${RENDER_QUEUE_MAX} jobs, so nothing was queued`);
      return { source: `render queue: ${queue.size} of ${RENDER_QUEUE_MAX} waiting`, data: { job } };
    },
  };
}

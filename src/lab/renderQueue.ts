/**
 * The render queue (PET-1174, CHG-0003): public scene specs that wait for the renderer on Pete-AI, and
 * the LAN door its worker pulls them from (petedio-workspace `lab-scene/render/worker.py --pull`).
 *
 * ⚠ OFF UNLESS LAB_RENDER_HOST IS SET. With no door there is no queue, and nothing accepts a render.
 * ⚠ ONLY A CHECKED PUBLIC SPEC GETS IN. It holds layers, counts and statuses and no free text, so the
 * door has no bearer. It answers one peer, as the metrics door does.
 * ⚠ THE QUEUE IS IN MEMORY. A restart drops what waits, and the caller queues it again.
 */
import { randomBytes } from 'node:crypto';
import { PublicSpec, type PublicSceneSpec } from './machine/sceneSpec.js';

/** A render takes minutes and the worker yields to the models, so a short queue is enough. */
export const RENDER_QUEUE_MAX = 5;

export interface RenderJob {
  id: string;
  spec: PublicSceneSpec;
}

export class RenderQueue {
  private readonly jobs: RenderJob[] = [];

  constructor(private readonly now: () => Date = () => new Date()) {}

  get size(): number {
    return this.jobs.length;
  }

  get full(): boolean {
    return this.jobs.length >= RENDER_QUEUE_MAX;
  }

  /** The job id, or null when the queue is full. It checks the spec again and throws on a bad one. */
  add(spec: unknown): string | null {
    const checked = PublicSpec.parse(spec);
    if (this.full) return null;
    // The worker takes a to z, 0 to 9 and hyphens, at most 48 characters.
    const id = `s-${this.now().toISOString().replace(/\D/g, '').slice(0, 14)}-${randomBytes(4).toString('hex')}`;
    this.jobs.push({ id, spec: checked });
    return id;
  }

  next(): RenderJob | null {
    return this.jobs[0] ?? null;
  }

  take(id: string): boolean {
    const i = this.jobs.findIndex((j) => j.id === id);
    if (i < 0) return false;
    this.jobs.splice(i, 1);
    return true;
  }
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** GET /v1/render/next, then POST /v1/render/taken/<id> once the worker holds the spec. */
export function createRenderHandler(deps: { queue: RenderQueue; allowedPeer: string; log?: (msg: string, fields?: Record<string, unknown>) => void }) {
  return async (req: Request, peer: string | undefined): Promise<Response> => {
    const source = (peer ?? '').replace(/^::ffff:/, '');
    if (source !== deps.allowedPeer) {
      deps.log?.('render door refused', { level: 'warn', peer: source });
      return json({ error: 'forbidden' }, 403);
    }
    const path = new URL(req.url).pathname;
    if (req.method === 'GET' && path === '/v1/render/next') {
      const job = deps.queue.next();
      return job ? json(job) : new Response(null, { status: 204 });
    }
    const taken = /^\/v1\/render\/taken\/([a-z0-9-]{1,48})$/.exec(path)?.[1];
    if (req.method === 'POST' && taken) {
      if (!deps.queue.take(taken)) return json({ error: 'no such job' }, 404);
      deps.log?.('render job taken', { job: taken, waiting: deps.queue.size });
      return json({ ok: true });
    }
    return json({ error: 'not found' }, 404);
  };
}

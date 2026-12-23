/**
 * The public tier of the 3D scene spec (CHG-0003, PET-1137). The home of the shape is
 * petedio-workspace `lab-scene/lab_scene/spec.py`, which the renderer runs again before it draws.
 * Keep the two in step: a change there needs the same change here.
 *
 * ⚠ PUBLIC ONLY, AND NO FREE TEXT. Every string is from a fixed set or a fixed numbering, so no
 * field can carry an address, a port, a VMID or a host name.
 */
import { z } from 'zod';

export const LAYER_IDS = ['hardware', 'platform', 'data', 'identity_edge', 'delivery', 'observability', 'change'] as const;
export type LayerId = (typeof LAYER_IDS)[number];
const LAYER_LABELS = ['Hardware', 'Platform', 'Data', 'Identity and edge', 'Delivery', 'Observability', 'Change'] as const;
const NODE_LABELS = ['Media', 'Core services', 'Apps', 'Compute', 'Cluster nodes', 'Bare metal'] as const;
const BLOCKS = ['media', 'core', 'apps', 'compute', 'node', 'bare-metal'] as const;
export const EVENT_LABELS = { change: 'Change', pr: 'Pull request', deploy: 'Deploy' } as const;
export const MAX_EVENTS = 200;

const realTime = (v: string): boolean => {
  const t = Date.parse(v);
  return Number.isFinite(t) && new Date(t).toISOString() === v.replace('Z', '.000Z');
};

const Event = z.strictObject({
  id: z.string().regex(/^e[0-9]{1,3}$/),
  target: z.string().regex(/^g[0-9]{1,3}$/),
  kind: z.enum(['change', 'pr', 'deploy']),
  change_id: z.string().regex(/^CHG-[0-9]{4}$/),
  at: z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/).refine(realTime, 'must be a real UTC time'),
  label: z.enum(['Change', 'Pull request', 'Deploy']),
});
export type SceneEvent = z.infer<typeof Event>;

export const PublicSpec = z
  .strictObject({
    spec: z.literal(1),
    tier: z.literal('public'),
    title: z.enum(['The lab, by layer', 'The lab, by layer and change']),
    style: z.enum(['iso', 'cinematic']),
    layers: z.array(z.strictObject({ id: z.enum(LAYER_IDS), label: z.enum(LAYER_LABELS) })).min(1).max(LAYER_IDS.length),
    nodes: z
      .array(
        z.strictObject({
          id: z.string().regex(/^g[0-9]{1,3}$/),
          layer: z.enum(LAYER_IDS),
          label: z.enum(NODE_LABELS),
          block: z.enum(BLOCKS),
          status: z.enum(['live', 'down', 'unknown']),
          count: z.number().int().min(1).max(40),
        }),
      )
      .max(400),
    links: z.array(z.strictObject({ from: z.string(), to: z.string(), kind: z.enum(['runs-on', 'lan', 'mesh', 'depends', 'change']) })).max(1000),
    events: z.array(Event).max(MAX_EVENTS),
  })
  .superRefine((s, ctx) => {
    const bad = (message: string) => ctx.addIssue({ code: 'custom', message });
    const layers = new Set(s.layers.map((l) => l.id));
    if (layers.size !== s.layers.length) bad('a layer is listed twice');
    // The numbering is the rule that keeps a VMID or a port out of an id.
    if (s.nodes.some((n, i) => n.id !== `g${i + 1}`)) bad('nodes are numbered g1, g2, ... in order');
    if (s.events.some((e, i) => e.id !== `e${i + 1}`)) bad('events are numbered e1, e2, ... in order');
    const ids = new Set(s.nodes.map((n) => n.id));
    if (s.nodes.some((n) => !layers.has(n.layer))) bad('a node names a layer that is not listed');
    if (s.links.some((l) => !ids.has(l.from) || !ids.has(l.to))) bad('a link names a node that is not listed');
    if (s.events.some((e) => !ids.has(e.target))) bad('an event names a node that is not listed');
  });
export type PublicSceneSpec = z.infer<typeof PublicSpec>;

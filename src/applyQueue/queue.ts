/**
 * The apply queue's file (CHG-0028, PET-1248): `apply-queue.json` at the root of petedio-iac `main`.
 * A thread adds a queue in a pull request, so every step is reviewed before Reflex can start it.
 *
 * ```json
 * { "queues": [ { "id": "ddd-1", "change": "CHG-0028",
 *     "steps": [ { "target": "services/configure-warehouse.yml", "pet": "PET-1246" } ] } ] }
 * ```
 */
export interface QueueStep {
  target: string;
  pet: string;
  args: string;
}

export interface Queue {
  id: string;
  change: string;
  steps: QueueStep[];
}

// A leading letter keeps state keys in insertion order.
const ID = /^[a-z][a-z0-9-]{0,39}$/;
const CHANGE = /^(CHG-\d{4,6}|solo)$/;
const TARGET = /^[a-z0-9_-]+\/[a-z0-9_-]+\.yml$/;
const PET = /^PET-\d{1,6}$/;
const ARGS = /^(batch=(apps|platform|plex|rest))?$/;
/** This playbook refuses an apply without a batch, and only after the tap. */
const NEEDS_BATCH = 'base/patch-guests.yml';
const MAX_QUEUES = 20;
const MAX_STEPS = 20;

/** One step's identity within its queue. Editing the list never moves a finished step's record to another step. */
export const stepKey = (s: QueueStep): string => `${s.target} ${s.pet} ${s.args}`;

function check(ok: boolean, what: string): asserts ok {
  if (!ok) throw new Error(`apply-queue.json: ${what}`);
}

const str = (v: unknown, re: RegExp): v is string => typeof v === 'string' && re.test(v);

/** The queues in file order. One bad value refuses the whole file, so a typo never starts half a queue. */
export function parseQueues(text: string): Queue[] {
  const doc = JSON.parse(text) as { queues?: unknown };
  check(Array.isArray(doc?.queues), 'no "queues" list');
  check(doc.queues.length <= MAX_QUEUES, `more than ${MAX_QUEUES} queues`);
  const ids = new Set<string>();
  return doc.queues.map((raw) => {
    const q = raw as { id?: unknown; change?: unknown; steps?: unknown };
    check(str(q?.id, ID), 'a queue has a bad "id"');
    check(!ids.has(q.id), `queue ${q.id} appears twice`);
    ids.add(q.id);
    check(str(q.change, CHANGE), `queue ${q.id} has a bad "change"`);
    check(Array.isArray(q.steps) && q.steps.length > 0 && q.steps.length <= MAX_STEPS, `queue ${q.id} needs 1 to ${MAX_STEPS} steps`);
    const keys = new Set<string>();
    const steps = q.steps.map((r) => {
      const s = r as { target?: unknown; pet?: unknown; args?: unknown };
      const args = s?.args ?? '';
      check(str(s?.target, TARGET) && str(s.pet, PET) && str(args, ARGS), `queue ${q.id} has a bad step`);
      check(s.target !== NEEDS_BATCH || args !== '', `queue ${q.id}: ${NEEDS_BATCH} needs a batch`);
      const out = { target: s.target, pet: s.pet, args };
      check(!keys.has(stepKey(out)), `queue ${q.id} lists a step twice`);
      keys.add(stepKey(out));
      return out;
    });
    return { id: q.id, change: q.change, steps };
  });
}

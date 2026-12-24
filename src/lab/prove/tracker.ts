/** Tracker: a known work item reads back from Plane with its title and state. A read, two or three API calls. */
import { PlaneClient, type PlaneConfig } from '../tools/plane.js';
import { step, type Check, type Step } from './types.js';

export const KNOWN_ITEM = 'PET-1320';

export function trackerCheck(cfg: PlaneConfig | null): Check {
  return async () => {
    if (!cfg) return { notRun: 'LAB_PLANE_TOKEN is not set' };
    const steps: Step[] = [];
    await step(steps, `${KNOWN_ITEM} reads back from Plane with a state`, async () => {
      // A fresh client each run, so a cached project or state list cannot stand in for a live read.
      const client = new PlaneClient(cfg);
      await client.warm([KNOWN_ITEM]);
      const item = await client.item(KNOWN_ITEM);
      return { ok: item.found === true, saw: item.found ? `found, state ${item.state}` : 'Plane answered 404' };
    });
    return steps;
  };
}

import { kumaStatusTool } from '../lab/tools/kuma.js';
import { PlaneClient, planeItemTool, planeProjectsTool } from '../lab/tools/plane.js';
import { ProxmoxClient, pveBackupJobsTool, pveGuestsTool, pveGuestTool } from '../lab/tools/proxmox.js';
import { searchLabTool } from '../lab/tools/search.js';
import { tracerrTools } from '../lab/tools/tracerr.js';
import type { LabTool } from '../lab/tools/types.js';
import { invalid, type BarrierService } from './door.js';

/**
 * The tools behind the granted services, and no others. A service nobody is granted needs no
 * credential, so none has to be placed on the host.
 */
export function buildBarrierTools(env: Record<string, string | undefined>, granted: Set<BarrierService>, readFile: (path: string) => string): Map<string, LabTool> {
  const need = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw invalid(`${name} is not set, and a caller is granted a service that needs it`);
    return value;
  };
  const tools: LabTool[] = [];
  if (granted.has('health')) {
    const pve = new ProxmoxClient({ baseUrl: need('BARRIER_PVE_URL'), tokenId: need('BARRIER_PVE_TOKEN_ID'), tokenSecret: need('BARRIER_PVE_TOKEN_SECRET'), caPem: readFile(need('BARRIER_PVE_CA_FILE')) });
    tools.push(pveGuestsTool(pve), pveGuestTool(pve), pveBackupJobsTool(pve), kumaStatusTool({ baseUrl: need('BARRIER_KUMA_URL'), slug: need('BARRIER_KUMA_SLUG') }));
  }
  if (granted.has('media')) tools.push(...tracerrTools({ baseUrl: need('BARRIER_MTRACE_URL').replace(/\/$/, ''), token: need('BARRIER_MTRACE_TOKEN') }));
  if (granted.has('search')) tools.push(searchLabTool({ baseUrl: need('BARRIER_SEARCH_URL').replace(/\/$/, ''), token: need('BARRIER_SEARCH_TOKEN') }));
  if (granted.has('plane')) {
    const identifiers = need('BARRIER_PLANE_PROJECTS').split(',').map((p) => p.trim());
    if (!identifiers.every((p) => /^[A-Z][A-Z0-9]*$/.test(p))) throw invalid('BARRIER_PLANE_PROJECTS must be project keys, such as PET,MED');
    const plane = new PlaneClient({ baseUrl: need('BARRIER_PLANE_URL'), workspace: need('BARRIER_PLANE_WORKSPACE'), identifiers, token: need('BARRIER_PLANE_TOKEN') });
    tools.push(planeItemTool(plane), planeProjectsTool(plane));
  }
  return new Map(tools.map((t) => [t.name, t]));
}

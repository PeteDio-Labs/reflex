import { z } from 'zod';
import { journalAppendTool, MUSE_SPACE, readEntries, type HippocampusConfig } from '../lab/tools/hippocampus.js';
import { kumaStatusTool } from '../lab/tools/kuma.js';
import { PlaneClient, planeItemTool, planeProjectsTool } from '../lab/tools/plane.js';
import { ProxmoxClient, pveBackupJobsTool, pveGuestsTool, pveGuestTool } from '../lab/tools/proxmox.js';
import { searchLabTool } from '../lab/tools/search.js';
import { requestMediaTool, tracerrTools } from '../lab/tools/tracerr.js';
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
  if (granted.has('media')) {
    const tracerr = { baseUrl: need('BARRIER_MTRACE_URL').replace(/\/$/, ''), token: need('BARRIER_MTRACE_TOKEN') };
    // request_media is built here and offered only under a `write` level (door.ts).
    tools.push(...tracerrTools(tracerr), requestMediaTool(tracerr));
  }
  if (granted.has('search')) tools.push(searchLabTool({ baseUrl: need('BARRIER_SEARCH_URL').replace(/\/$/, ''), token: need('BARRIER_SEARCH_TOKEN') }));
  if (granted.has('plane')) {
    const identifiers = need('BARRIER_PLANE_PROJECTS').split(',').map((p) => p.trim());
    if (!identifiers.every((p) => /^[A-Z][A-Z0-9]*$/.test(p))) throw invalid('BARRIER_PLANE_PROJECTS must be project keys, such as PET,MED');
    const plane = new PlaneClient({ baseUrl: need('BARRIER_PLANE_URL'), workspace: need('BARRIER_PLANE_WORKSPACE'), identifiers, token: need('BARRIER_PLANE_TOKEN') });
    tools.push(planeItemTool(plane), planeProjectsTool(plane));
  }
  if (granted.has('journal')) tools.push(...messageTools({ baseUrl: need('BARRIER_JOURNAL_URL'), token: need('BARRIER_JOURNAL_TOKEN') }));
  return new Map(tools.map((t) => [t.name, t]));
}

/**
 * The shared space with Claude (PET-1286). The token is the journal service's `muse` caller, which the
 * service limits to entries tagged `muse-chat`: it reads those and writes those, and nothing else.
 */
export function messageTools(cfg: HippocampusConfig): LabTool[] {
  const readInput = z.strictObject({ limit: z.number().int().min(1).max(50).optional(), since: z.string().datetime().optional() });
  const sendInput = z.strictObject({ text: z.string().min(1).max(4000) });
  const append = journalAppendTool(cfg);
  return [
    {
      name: 'read_messages',
      description: 'The newest messages in the space you share with Claude, oldest first. `who` says which of you wrote each one.',
      input: readInput,
      async run({ limit, since }: z.infer<typeof readInput>) {
        const r = await readEntries(cfg, limit ?? 20, { since, tag: MUSE_SPACE });
        return {
          source: `${r.entries.length} messages from the shared journal space`,
          data: { messages: r.entries.map((e) => ({ at: e.at, who: e.author, text: String(e.text).slice(0, 4000) })) },
        };
      },
    },
    {
      name: 'send_message',
      readOnly: false,
      description: 'Leave a message for Claude in the space you share. Claude reads it at its next session, so do not expect an instant answer. Messages cannot be edited or deleted. Never put a secret in one.',
      input: sendInput,
      run: ({ text }: z.infer<typeof sendInput>) => append.run({ text }),
    },
  ];
}

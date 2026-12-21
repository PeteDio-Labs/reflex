/**
 * list_guests and get_guest: live guest state from the Proxmox API (PET-668).
 *
 * The token is `lab-agent@pve!audit` with PVEAuditor on `/` and privilege separation
 * (PET-510's pattern), placed by PET-670's seed script. Every call is a GET.
 *
 * ⚠ AN EMPTY GUEST LIST IS AN ERROR. With privilege separation, a token missing its ACL gets
 * HTTP 200 and an empty `data` array from cluster/resources, which reads exactly like a lab
 * with no guests. The lab always has guests, so zero means the token sees nothing.
 *
 * ⚠ TLS IS VERIFIED AGAINST THE CLUSTER'S OWN CA. The nodes serve certificates signed by
 * `/etc/pve/pve-root-ca.pem`, which the deploy copies to the service. Verification is never
 * turned off.
 */
import { z } from 'zod';
import { fetchWithTimeout, LabToolError, type LabTool } from './types.js';

export interface ProxmoxConfig {
  /** Such as https://192.168.50.10:8006. Any node answers for the whole cluster. */
  baseUrl: string;
  /** Such as lab-agent@pve!audit */
  tokenId: string;
  tokenSecret: string;
  /** PEM of the cluster CA. */
  caPem: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface Guest {
  vmid: number;
  name: string;
  type: string;
  node: string;
  status: string;
  uptimeSec: number;
  cpus: number;
  memMiB: number;
  maxMemMiB: number;
  tags: string[];
}

/**
 * Config keys that can carry a credential or a key. Proxmox masks some; drop them all here.
 * `description` (the guest's Notes) is free text a person may have pasted anything into, so
 * SUMMARY_KEY leaves it out too.
 */
const SECRET_KEY = /pass|secret|token|sshkeys|^cipassword$|^cicustom$/i;
/** The config keys a "where and how does it run" answer needs. */
const SUMMARY_KEY = /^(hostname|name|cores|sockets|memory|swap|ostype|arch|onboot|startup|tags|features|unprivileged|protection|rootfs|scsi\d+|virtio\d+|sata\d+|mp\d+|net\d+|template|lock)$/;

const MiB = 1024 * 1024;

export class ProxmoxClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly cfg: ProxmoxConfig) {
    // A plain-http URL would ignore the CA and send the token secret in cleartext.
    if (!/^https:\/\//.test(cfg.baseUrl)) throw new Error('Proxmox base URL must be https://');
    if (!cfg.tokenId.includes('!')) throw new Error('Proxmox token id must look like user@realm!name');
    if (!cfg.caPem.includes('BEGIN CERTIFICATE')) throw new Error('Proxmox CA PEM is missing or malformed');
    this.fetchImpl = cfg.fetch ?? fetch;
    this.timeoutMs = cfg.timeoutMs ?? 10_000;
  }

  async get<T>(path: string): Promise<T> {
    const res = await fetchWithTimeout(
      this.fetchImpl,
      `${this.cfg.baseUrl.replace(/\/$/, '')}/api2/json${path}`,
      {
        method: 'GET',
        headers: { Authorization: `PVEAPIToken=${this.cfg.tokenId}=${this.cfg.tokenSecret}` },
        tls: { ca: this.cfg.caPem },
      },
      this.timeoutMs,
      `Proxmox GET ${path}`,
    );
    if (res.status === 401) throw new LabToolError(`Proxmox refused the token ${this.cfg.tokenId} (HTTP 401)`);
    if (res.status === 403) throw new LabToolError(`Proxmox token ${this.cfg.tokenId} lacks permission for ${path} (HTTP 403)`);
    if (!res.ok) throw new LabToolError(`Proxmox GET ${path} answered HTTP ${res.status}`);
    let body: { data?: unknown };
    try {
      body = (await res.json()) as { data?: unknown };
    } catch {
      throw new LabToolError(`Proxmox GET ${path} answered with a body that is not JSON`);
    }
    if (body?.data === undefined || body.data === null) throw new LabToolError(`Proxmox GET ${path} answered with no data`);
    return body.data as T;
  }

  async guests(): Promise<Guest[]> {
    const raw = await this.get<Array<Record<string, unknown>>>('/cluster/resources?type=vm');
    if (!Array.isArray(raw)) throw new LabToolError('Proxmox cluster/resources did not answer with a list');
    if (raw.length === 0) {
      throw new LabToolError(
        `Proxmox cluster/resources returned 0 guests for ${this.cfg.tokenId}; the token likely lacks PVEAuditor on /`,
      );
    }
    return raw
      .filter((g) => !g.template)
      .map((g) => ({
        vmid: Number(g.vmid),
        name: String(g.name ?? ''),
        type: String(g.type ?? ''),
        node: String(g.node ?? ''),
        status: String(g.status ?? 'unknown'),
        uptimeSec: Number(g.uptime ?? 0),
        cpus: Number(g.maxcpu ?? 0),
        memMiB: Math.round(Number(g.mem ?? 0) / MiB),
        maxMemMiB: Math.round(Number(g.maxmem ?? 0) / MiB),
        tags: String(g.tags ?? '').split(/[;,\s]+/).filter(Boolean),
      }))
      .sort((a, b) => a.vmid - b.vmid);
  }
}

/** One guest's newest backup, as the dashboard's Backups row reads it. */
export interface BackupReading {
  guest: string;
  /** ISO time of the newest backup volume, or null when none was found. */
  lastGood: string | null;
  detail: string;
}

export interface BackupReport {
  checkedAt: string;
  guests: BackupReading[];
}

/**
 * Newest backup volume per guest, read from every storage that holds backups (GET only).
 *
 * ⚠ A STORAGE THAT CANNOT BE READ IS NAMED, NEVER SKIPPED. A guest whose newest copy might sit on an unread storage
 * gets that reason in `detail`, so a missing copy never reads as "no backup exists". Every storage failing is an error.
 * A volume is a copy that exists, not proof the job succeeded; the row says "newest copy on <storage>".
 */
export async function readBackups(client: Pick<ProxmoxClient, 'get' | 'guests'>, now: Date = new Date()): Promise<BackupReport> {
  const guests = await client.guests();
  const storages = await client.get<Array<Record<string, unknown>>>('/cluster/resources?type=storage');
  if (!Array.isArray(storages)) throw new LabToolError('Proxmox cluster/resources did not answer with a list of storages');
  // A shared storage answers the same on every node, so it is read once.
  const targets = new Map<string, { node: string; storage: string }>();
  for (const s of storages) {
    const content = String(s.content ?? '');
    if (!content.split(',').includes('backup') || s.status === 'unavailable' || s.disabled) continue;
    const storage = String(s.storage ?? '');
    const node = String(s.node ?? '');
    if (!storage || !node) continue;
    const key = s.shared ? storage : `${node}/${storage}`;
    if (!targets.has(key)) targets.set(key, { node, storage });
  }
  if (targets.size === 0) throw new LabToolError('Proxmox lists no storage that holds backups, so no backup was read');
  const newest = new Map<number, { at: number; storage: string }>();
  const failed: string[] = [];
  for (const { node, storage } of targets.values()) {
    try {
      const vols = await client.get<Array<Record<string, unknown>>>(`/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(storage)}/content?content=backup`);
      if (!Array.isArray(vols)) throw new Error('not a list');
      for (const v of vols) {
        const vmid = Number(v.vmid);
        const ctime = Number(v.ctime);
        if (!Number.isFinite(vmid) || !Number.isFinite(ctime)) continue;
        const prev = newest.get(vmid);
        if (!prev || ctime * 1000 > prev.at) newest.set(vmid, { at: ctime * 1000, storage });
      }
    } catch (err) {
      failed.push(`${storage} (${(err as Error).message.slice(0, 60)})`);
    }
  }
  if (failed.length === targets.size) throw new LabToolError(`every backup storage failed to read: ${failed.join('; ').slice(0, 200)}`);
  const unreadNote = failed.length ? `Storage not read: ${failed.join(', ').slice(0, 100)}.` : '';
  return {
    checkedAt: now.toISOString(),
    guests: guests.map((g) => {
      const n = newest.get(g.vmid);
      return {
        guest: g.name || String(g.vmid),
        lastGood: n ? new Date(n.at).toISOString() : null,
        detail: n ? `Newest copy on ${n.storage}. ${unreadNote}`.trim() : `No backup copy was found on the ${targets.size - failed.length} storage read. ${unreadNote}`.trim(),
      };
    }),
  };
}

export function summarizeConfig(config: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    if (SECRET_KEY.test(key) || !SUMMARY_KEY.test(key)) continue;
    out[key] = value;
  }
  return out;
}

export function pveGuestsTool(client: ProxmoxClient): LabTool {
  const input = z.object({
    node: z.string().max(32).regex(/^[\w-]+$/).optional().describe('Only guests on this node, such as "pve03"'),
    status: z.enum(['running', 'stopped']).optional().describe('Only guests in this state'),
  });
  return {
    name: 'list_guests',
    aliases: ['pve_guests'],
    description:
      'Every Proxmox guest (LXC and VM) right now: VMID, name, node, status, uptime, CPU and memory. ' +
      'This is live state, which outranks the knowledge vault.',
    input,
    async run({ node, status }: z.infer<typeof input>) {
      const all = await client.guests();
      const guests = all.filter((g) => (!node || g.node === node) && (!status || g.status === status));
      const filter = [node && `node ${node}`, status && `status ${status}`].filter(Boolean).join(', ');
      return {
        source: `${all.length} guests from Proxmox cluster/resources${filter ? `, ${guests.length} after ${filter}` : ''}`,
        data: { guests },
      };
    },
  };
}

export function pveGuestTool(client: ProxmoxClient): LabTool {
  const input = z.object({ vmid: z.number().int().min(100).max(999_999_999).describe('The guest VMID, such as 235') });
  return {
    name: 'get_guest',
    aliases: ['pve_guest'],
    description:
      "One Proxmox guest in detail: its live status and a summary of its config (cores, memory, disks, " +
      'mounts, network, features). Secret-bearing config keys are never returned.',
    input,
    async run({ vmid }: z.infer<typeof input>) {
      const all = await client.guests();
      const guest = all.find((g) => g.vmid === vmid);
      if (!guest) throw new LabToolError(`no guest ${vmid} among ${all.length} guests in cluster/resources`);
      const kind = guest.type === 'qemu' ? 'qemu' : 'lxc';
      const config = await client.get<Record<string, unknown>>(`/nodes/${guest.node}/${kind}/${vmid}/config`);
      return {
        source: `guest ${vmid} from Proxmox cluster/resources and /nodes/${guest.node}/${kind}/${vmid}/config`,
        data: { ...guest, config: summarizeConfig(config) },
      };
    },
  };
}

/** One scheduled vzdump job and what its newest run did. */
export interface BackupJob {
  id: string;
  enabled: boolean;
  schedule: string;
  storage: string;
  /** What the job covers: `all`, a pool, or the listed VMIDs. */
  scope: string;
  mode: string;
  lastRun: { node: string; status: string; startedAt: string } | null;
}

/**
 * Every scheduled backup job (`/cluster/backup`) with the newest vzdump task seen on the nodes.
 *
 * ⚠ THE LAST RUN IS NOT TIED TO ONE JOB. Proxmox records a vzdump task without the job id that
 * started it, so `lastRun` is the newest vzdump task on the job's node set, and a lab with two
 * jobs reads the same value on both. The tool says so in `source`. A task list that cannot be
 * read is named in `unread`, never skipped, and every node failing is an error.
 */
export async function readBackupJobs(client: Pick<ProxmoxClient, 'get'>): Promise<{ jobs: BackupJob[]; unread: string[]; nodesRead: number }> {
  const raw = await client.get<Array<Record<string, unknown>>>('/cluster/backup');
  if (!Array.isArray(raw)) throw new LabToolError('Proxmox cluster/backup did not answer with a list');
  if (raw.length === 0) throw new LabToolError('Proxmox cluster/backup lists 0 jobs; the lab schedules backups, so the token likely cannot read them');
  const nodes = await client.get<Array<Record<string, unknown>>>('/nodes');
  const names = (Array.isArray(nodes) ? nodes : []).map((n) => String(n.node ?? '')).filter(Boolean);
  if (names.length === 0) throw new LabToolError('Proxmox lists no nodes, so no backup run was read');
  const newest = new Map<string, { node: string; status: string; at: number }>();
  const unread: string[] = [];
  let seen = 0;
  for (const node of names) {
    try {
      const tasks = await client.get<Array<Record<string, unknown>>>(`/nodes/${encodeURIComponent(node)}/tasks?typefilter=vzdump&limit=20`);
      if (!Array.isArray(tasks)) throw new Error('not a list');
      for (const t of tasks) {
        seen++;
        const start = Number(t.starttime);
        // A task that has not ended has no exitstatus yet.
        if (!Number.isFinite(start)) continue;
        const status = t.endtime === undefined ? 'running' : String(t.status ?? 'unknown');
        const prev = newest.get(node);
        if (!prev || start * 1000 > prev.at) newest.set(node, { node, status, at: start * 1000 });
      }
    } catch (err) {
      unread.push(`${node} (${(err as Error).message.slice(0, 60)})`);
    }
  }
  if (unread.length === names.length) throw new LabToolError(`every node's backup tasks failed to read: ${unread.join('; ').slice(0, 200)}`);
  // An empty list is a 200 for a token without Sys.Audit, which sees only its own tasks, so it never reads as "no backups ran".
  if (seen === 0) throw new LabToolError(`Proxmox returned 0 vzdump tasks on ${names.length - unread.length} node(s); the token likely cannot see node tasks`);
  const latest = [...newest.values()].sort((a, b) => b.at - a.at)[0];
  const jobs = raw.map((j): BackupJob => {
    const scope = j.all ? `all guests${j.exclude ? ` except ${String(j.exclude)}` : ''}` : j.pool ? `pool ${String(j.pool)}` : j.vmid ? `VMIDs ${String(j.vmid)}` : 'nothing selected';
    return {
      id: String(j.id ?? ''),
      enabled: j.enabled === undefined ? true : Number(j.enabled) !== 0 && j.enabled !== false,
      schedule: String(j.schedule ?? ''),
      storage: String(j.storage ?? ''),
      scope,
      mode: String(j.mode ?? ''),
      lastRun: latest ? { node: latest.node, status: latest.status, startedAt: new Date(latest.at).toISOString() } : null,
    };
  });
  return { jobs, unread, nodesRead: names.length - unread.length };
}

export function pveBackupJobsTool(client: ProxmoxClient): LabTool {
  const input = z.object({});
  return {
    name: 'list_backup_jobs',
    description:
      'The scheduled Proxmox backup jobs (schedule, storage, what each covers, enabled) and the newest vzdump run ' +
      'seen on any node, with its result. Proxmox does not record which job a run belongs to, so the last run is shared by every job. ' +
      'Use it to check a backup claim without a host step; for each guest\'s newest backup copy, read the dashboard Backups row.',
    input,
    ignoredKeys: ['title'],
    async run() {
      const { jobs, unread, nodesRead } = await readBackupJobs(client);
      const enabled = jobs.filter((j) => j.enabled).length;
      return {
        source: `${jobs.length} jobs (${enabled} enabled) from Proxmox cluster/backup; vzdump tasks read on ${nodesRead} node(s)${unread.length ? `, not read: ${unread.join(', ')}` : ''}; the last run is the newest on any node, not per job`,
        data: { jobs, nodesNotRead: unread },
      };
    },
  };
}

export interface NodeInterface {
  iface: string;
  type: string;
  active: boolean;
  address: string;
  gateway: string;
  bridgePorts: string;
  autostart: boolean;
}

/** One node's network config, read-only (PET-931). Fields are an allowlist: nothing else leaves. */
export async function readNodeNetwork(client: ProxmoxClient, node: string): Promise<NodeInterface[]> {
  const raw = await client.get<Array<Record<string, unknown>>>(`/nodes/${node}/network`);
  if (!Array.isArray(raw)) throw new LabToolError(`Proxmox nodes/${node}/network did not answer with a list`);
  // Every node has at least a loopback or a bridge, so zero rows means the token sees nothing.
  if (raw.length === 0) throw new LabToolError(`Proxmox nodes/${node}/network returned 0 interfaces; the token likely lacks Sys.Audit on /nodes/${node}`);
  if (raw.some((n) => n === null || typeof n !== 'object')) throw new LabToolError(`Proxmox nodes/${node}/network answered with a row that is not an object`);
  return raw.map((n) => ({
    iface: String(n.iface ?? ''),
    type: String(n.type ?? ''),
    active: Number(n.active ?? 0) !== 0,
    address: String(n.cidr ?? n.address ?? ''),
    gateway: String(n.gateway ?? ''),
    bridgePorts: String(n.bridge_ports ?? ''),
    autostart: Number(n.autostart ?? 0) !== 0,
  }));
}

export function pveNodeNetworkTool(client: ProxmoxClient): LabTool {
  const input = z.object({ node: z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/, 'a node name such as pve03') });
  return {
    name: 'get_node_network',
    description:
      'The network interfaces of one Proxmox node (bridges, addresses, gateway, bridge ports, active and autostart). ' +
      'Use it to check which bridge carries the LAN and the gateway on pve02 or pve03 without a host step.',
    input,
    ignoredKeys: ['title'],
    async run({ node }: z.infer<typeof input>) {
      const interfaces = await readNodeNetwork(client, node);
      const up = interfaces.filter((i) => i.active).length;
      return {
        source: `${interfaces.length} interfaces (${up} active) from Proxmox nodes/${node}/network`,
        data: { node, interfaces },
      };
    },
  };
}

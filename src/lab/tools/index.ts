/**
 * The lab tool library (PET-668): one registry of read-only tools that both front doors use.
 * The lab-map agent's /lab loop (PET-669) and the lab MCP at pdlab.dev/mcp/lab (PET-667)
 * each build it once from their settings and call tools through callTool.
 *
 * It ships unused: nothing in the Reflex process imports it.
 */
import { GitClone } from './git.js';
import { findHostTool, HostIndex, hostNoteTool } from './hosts.js';
import { gitHistoryTool } from './history.js';
import { kumaStatusTool, type KumaConfig } from './kuma.js';
import { deskStatusTool, systemdStatusTool, type SystemctlRunner } from './local.js';
import { VaultMetadataClient, vaultPresenceTool, type VaultConfig } from './vault.js';
import { PlaneClient, planeItemTool, planeProjectsTool, type PlaneConfig } from './plane.js';
import { labOverviewTool } from './overview.js';
import { searchLabTool, type SearchConfig } from './search.js';
import { ProxmoxClient, pveBackupJobsTool, pveNodeNetworkTool, pveGuestsTool, pveGuestTool, type ProxmoxConfig } from './proxmox.js';
import { inputJsonSchema, type LabTool } from './types.js';

export { callTool, capText, inputJsonSchema, LabToolError, type LabTool, type ToolResult } from './types.js';
export { GitClone, runGit, type GitRunner } from './git.js';
export { secretsHealth, VaultMetadataClient } from './vault.js';

/** The units check_services reads on 237: the two processes this repo builds. */
export const LAB_UNITS = ['pete-bot.service', 'lab-agent.service'] as const;

export interface LabToolsConfig {
  /** A read-only clone of petedio-vault. */
  vault: GitClone;
  /** Clones of the public iac repos, named as callers will ask for them. */
  history: GitClone[];
  proxmox: ProxmoxConfig;
  kuma: KumaConfig;
  /** HashiCorp Vault, for check_secrets. `vault` above is the knowledge-vault clone. */
  secrets: VaultConfig;
  deskHealthUrl: string;
  /** Plane, for get_plane_item and list_plane_projects (PET-672, PET-859). Absent until the token is seeded, and then the tool is not offered. */
  plane?: PlaneConfig;
  /** petedio-search, for search_knowledge (PET-745). Absent until the token is seeded, and then the tool is not offered. */
  search?: SearchConfig;
  /** The systemd units on this host that check_services may read. */
  units: readonly string[];
  systemctl?: SystemctlRunner;
}

export function buildLabTools(cfg: LabToolsConfig): Map<string, LabTool> {
  const hosts = new HostIndex(cfg.vault);
  const pve = new ProxmoxClient(cfg.proxmox);
  const tools = [
    findHostTool(hosts),
    hostNoteTool(hosts),
    pveGuestsTool(pve),
    pveGuestTool(pve),
    pveBackupJobsTool(pve),
    pveNodeNetworkTool(pve),
    kumaStatusTool(cfg.kuma),
    gitHistoryTool(cfg.history),
    deskStatusTool({ healthUrl: cfg.deskHealthUrl }),
    systemdStatusTool(cfg.units, cfg.systemctl),
    vaultPresenceTool(new VaultMetadataClient(cfg.secrets)),
    ...(cfg.plane ? (() => { const c = new PlaneClient(cfg.plane); return [planeItemTool(c), planeProjectsTool(c)]; })() : []),
    ...(cfg.search ? [searchLabTool(cfg.search)] : []),
  ];
  const map = new Map(tools.map((t) => [t.name, t]));
  // The overview folds four of the tools above, so it is built from the finished map and listed first.
  return new Map([['get_overview', labOverviewTool(map)], ...map]);
}

/** The tool list in the shape both the Anthropic `tools` array and MCP `tools/list` take. */
export function toolDefinitions(tools: Map<string, LabTool>): Array<{ name: string; description: string; input_schema: Record<string, unknown> }> {
  return [...tools.values()].map((t) => ({ name: t.name, description: t.description, input_schema: inputJsonSchema(t.input) }));
}

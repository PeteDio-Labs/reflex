/**
 * Pulse's settings (PET-669), checked once at startup.
 *
 * ⚠ A BAD SETTING STOPS Pulse, AND ONLY Pulse. This process has one job, and starting it with a
 * missing token or clone would answer every /lab with an error that looks like a lab fault,
 * so it refuses to start and systemd shows why.
 *
 * The deploy writes these to /etc/lab-agent/lab-agent.env, 0400 lab-agent (PET-670).
 */
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { gatewayFromEnv } from '../clients/llmGateway.js';
import { doorFromEnv } from './tools/labModels.js';
import { parseAgents } from './access.js';
import { parseToolkits } from './toolkits.js';

/** 32 base64 characters carry 192 bits. Anything shorter was not minted by the seed script. */
const TOKEN = z.string().min(32, 'must be at least 32 characters').regex(/^\S+$/, 'must not contain whitespace');

const EnvSchema = z.object({
  LAB_PORT: z.coerce.number().int().min(1024).max(65535).default(3016),
  LAB_ASK_TOKEN: TOKEN,
  // The model backend (PET-742): a local Ollama lane. The Anthropic gateway is retired (PET-744),
  // so a stale LAB_PROVIDER=gateway is refused at startup instead of quietly running Ollama.
  LAB_PROVIDER: z.literal('ollama', { error: 'must be ollama; the Anthropic gateway was retired (PET-744)' }).default('ollama'),
  LAB_OLLAMA_URL: z.string().url().default('http://192.168.50.246:11434'),
  LAB_OLLAMA_NUM_CTX: z.coerce.number().int().min(2048).max(32768).default(8192),
  // The model gateway (PET-964). Both set routes every model call through it; either unset keeps Ollama direct.
  LAB_LLM_GATEWAY_URL: z.string().url().optional(),
  LAB_LLM_GATEWAY_TOKEN: z.string().optional(),
  // The gateway's embedding and Whisper doors (PET-1077): a per-caller bearer from its LLM_DOOR_TOKENS. Unset leaves embed and transcribe out.
  LAB_LLM_DOOR_TOKEN: z.string().optional(),
  // Callers that send a thalamus job class (PET-1074): comma-separated names, or `all`. Unset sends none.
  LAB_LLM_GATEWAY_JOBS: z.string().optional(),
  // run_check planner (PET-1321): the bearer for the gateway's POST /v1/proposals. Absent leaves the check not_run.
  LAB_PROVE_PROPOSAL_TOKEN: z.string().optional(),
  LAB_MODEL: z.string().min(1).optional(),
  LAB_PVE_URL: z.string().regex(/^https:\/\//, 'must be https://'),
  LAB_PVE_TOKEN_ID: z.string().regex(/^[^@\s]+@[^!\s]+![^\s=]+$/, 'must look like user@realm!name'),
  LAB_PVE_TOKEN_SECRET: z.string().min(8),
  LAB_PVE_CA_FILE: z.string().min(1).default('/etc/lab-agent/pve-root-ca.pem'),
  LAB_KUMA_URL: z.string().url().default('http://192.168.50.4:3001'),
  LAB_KUMA_SLUG: z.string().min(1).default('fault-study'),
  LAB_VAULT_CLONE: z.string().min(1),
  LAB_VAULT_ADDR: z.string().regex(/^https:\/\//, 'must be https://').default('https://192.168.50.223:8200'),
  LAB_VAULT_TOKEN: z.string().min(20),
  LAB_VAULT_CA_FILE: z.string().min(1).default('/etc/lab-agent/vault-ca.pem'),
  LAB_DESK_HEALTH_URL: z.string().url().default('http://127.0.0.1:3015/health'),
  // The nightly drift check (PET-671): Reflex's /v1/notify and its bearer, and the time
  // of day in UTC. The bearer is Reflex's notify token, which opens that route alone.
  LAB_NOTIFY_URL: z.string().url().default('http://127.0.0.1:3015/v1/notify'),
  LAB_NOTIFY_TOKEN: TOKEN,
  LAB_DRIFT_AT: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM in UTC').default('11:15'),
  // The MCP door (PET-667). Off until the Access app exists: LAB_ACCESS_AUD turns it on, and
  // then every MCP setting must be valid.
  LAB_MCP_HOST: z.ipv4().optional(),
  LAB_MCP_PORT: z.coerce.number().int().min(1024).max(65535).default(3017),
  LAB_MCP_PEER: z.ipv4().default('192.168.50.112'),
  LAB_ACCESS_TEAM_DOMAIN: z.string().regex(/^[a-z0-9-]+\.cloudflareaccess\.com$/, 'must look like <team>.cloudflareaccess.com').optional(),
  LAB_ACCESS_AUD: z.string().regex(/^[0-9a-f]{64}$/, 'must be the 64-hex AUD tag').optional(),
  LAB_ACCESS_EMAILS: z.string().optional(),
  // Agent service tokens for the lab MCP, `<client id>=<name>,...` (PET-904).
  LAB_ACCESS_AGENTS: z.string().optional(),
  // get_plane_item (PET-672). The tool is offered only when the token is set, so a deploy that
  // runs before the seed still starts.
  LAB_PLANE_URL: z.string().url().default('http://192.168.50.235:8080'),
  LAB_PLANE_WORKSPACE: z.string().min(1).default('petedio'),
  // Project identifiers get_plane_item may read (PET-859). GOOF stays out: it is personal.
  LAB_PLANE_PROJECTS: z.string().regex(/^[A-Z][A-Z0-9]{1,9}(,[A-Z][A-Z0-9]{1,9})*$/, 'must be identifiers such as PET,FOL').default('PET,FOL'),
  LAB_PLANE_TOKEN: TOKEN.optional(),
  // The job board get_glance counts by day (Pedro, 2026-12-16). A count only: get_plane_item still reads LAB_PLANE_PROJECTS alone.
  LAB_GLANCE_JOBS_PROJECT: z.string().regex(/^[A-Z][A-Z0-9]{1,9}$/, 'must be one identifier such as JOBS').default('JOBS'),
  // The public trace view (PET-806). Publishing is off unless both are set.
  LAB_TRACE_URL: z.string().regex(/^https:\/\//, 'must be https://').optional(),
  LAB_TRACE_SECRET: z.string().min(32).optional(),
  // search_knowledge (PET-745). The tool is offered only when the token is set.
  LAB_SEARCH_URL: z.string().url().default('http://192.168.50.12:8526'),
  LAB_SEARCH_TOKEN: TOKEN.optional(),
  // search_knowledge reranks by default (CHG-0031). `off` turns it back to the plain order.
  LAB_SEARCH_RERANK: z.enum(['on', 'off']).default('on'),
  // journal_append, journal_read and catch_up (PET-1158, PET-1162). Offered only when the token is set; it is the
  // `claude` bearer of the Hippocampus service on LXC 253.
  LAB_HIPPOCAMPUS_URL: z.string().url().default('http://192.168.50.253:8530'),
  LAB_HIPPOCAMPUS_TOKEN: TOKEN.optional(),
  // The nightly Hippocampus tidy (CHG-0005). It runs here so its model calls go through the gateway and show in its audit log.
  LAB_HIPPOCAMPUS_TIDY_TOKEN: TOKEN.optional(),
  LAB_HIPPOCAMPUS_TIDY_AT: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM in UTC').default('08:15'),
  // ask_doctor: the read-only media-doctor process on 127.0.0.1. Offered only when the token is set.
  LAB_DOCTOR_URL: z.string().url().default('http://127.0.0.1:8241'),
  LAB_DOCTOR_TOKEN: TOKEN.optional(),
  // request_codex_review and check_codex_review (the lab MCP only). Offered when the token is set;
  // it is Reflex's CODEX_REVIEW_BEARER_TOKEN, which opens /v1/codex-review alone.
  LAB_CODEX_REVIEW_URL: z.string().url().default('http://127.0.0.1:3015/v1/codex-review'),
  LAB_CODEX_REVIEW_TOKEN: TOKEN.optional(),
  // get_glance reads what waits on Pedro from Reflex's /v1/tracker, with LAB_ASK_TOKEN as the bearer.
  LAB_TRACKER_URL: z.string().url().default('http://127.0.0.1:3015/v1/tracker'),
  // get_alert (the lab MCP only): Reflex's append-only alert log on this host. Offered when set.
  LAB_ALERT_LOG_PATH: z.string().min(1).optional(),
  // query_logs and trace_request (the lab MCP only): Loki on metrics-240, read-only. Offered when set.
  LAB_LOKI_URL: z.string().url().optional(),
  // query_metrics (the lab MCP only): Prometheus on metrics-240, read-only, named queries only (PET-991). Offered when set.
  LAB_PROMETHEUS_URL: z.string().url().optional(),
  // The overnight log digest (PET-1151). Off until Claude has reviewed Qwen's reading of real samples.
  LAB_LOG_DIGEST: z.enum(['off', 'on']).default('off'),
  LAB_LOG_DIGEST_AT: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM in UTC').default('08:30'),
  // tracerr, for the media assistant (PET-869). 237 reaches its own LAN address through the
  // `lo` allowlist rule. The tools are offered only when the token is set, and the token is
  // lab-agent's own caller (`token_lab-agent`), never pete-bot's.
  LAB_MEDIA_TOOLKITS: z.string().optional(),
  // The plan, act, check state machine for media questions. off: the original loop. shadow: the original loop answers and one plan call is logged beside it. on: read questions use the machine; writes still use the original loop.
  LAB_MACHINE: z.enum(['off', 'shadow', 'on']).default('off'),
  // With LAB_MACHINE=on: a download or subtitle ask ends in its Confirm card from the machine (machine/writeCard.ts).
  LAB_MACHINE_PROPOSE: z.enum(['off', 'on']).default('off'),
  // The alert skill (machine/alertSkill.ts): on serves POST /v1/skill/alert. off answers 404, and Reflex keeps its plain triage.
  LAB_SKILL_ALERT: z.enum(['off', 'on']).default('off'),
  // The scene skill (machine/sceneSkill.ts): on serves POST /v1/skill/scene. It reads the change feed, so it needs LAB_LOKI_URL.
  LAB_SKILL_SCENE: z.enum(['off', 'on']).default('off'),
  // The brief skill (machine/briefSkill.ts): on sends one DM at 07:00 Eastern, only on a morning when something needs Pedro.
  LAB_SKILL_BRIEF: z.enum(['off', 'on']).default('off'),
  // Guests whose stop is their normal state, as a comma list of VMIDs, such as the staging box. The brief leaves them out.
  LAB_BRIEF_IGNORE_VMIDS: z.string().regex(/^(\d{3,9}(,\d{3,9})*)?$/, 'must be a comma list of VMIDs').default(''),
  // The render queue's LAN door (renderQueue.ts, PET-1174). Unset keeps the queue off. It answers LAB_RENDER_PEER alone, which is Pete-AI.
  LAB_RENDER_HOST: z.ipv4().optional(),
  LAB_RENDER_PORT: z.coerce.number().int().min(1024).max(65535).default(3020),
  LAB_RENDER_PEER: z.ipv4().default('192.168.50.182'),
  LAB_METRICS_HOST: z.ipv4().optional(),
  LAB_METRICS_PORT: z.coerce.number().int().min(1024).max(65535).default(3019),
  LAB_METRICS_PEER: z.ipv4().default('192.168.50.240'),
  LAB_MTRACE_URL: z.string().url().default('http://192.168.50.237:8237'),
  LAB_MTRACE_TOKEN: TOKEN.optional(),
  // Bazarr, for the subtitle search the owner confirms (PET-869). Offered only when the key is set.
  LAB_BAZARR_URL: z.string().url().default('http://192.168.50.222:6767'),
  LAB_BAZARR_KEY: z.string().min(16, 'must be at least 16 characters').regex(/^\S+$/, 'must not contain whitespace').optional(),
  LAB_IAC_CLONE: z.string().min(1),
  LAB_MEDIA_IAC_CLONE: z.string().min(1),
  // The vault is private and deploy keys are disabled org-wide, so its fetch carries a
  // read token from the petedio-workspace-mirror App (PET-670, PET-542).
  LAB_GITHUB_APP_ID: z.string().regex(/^\d+$/, 'must be a number'),
  LAB_GITHUB_APP_INSTALLATION_ID: z.string().regex(/^\d+$/, 'must be a number'),
  LAB_GITHUB_APP_KEY_FILE: z.string().min(1).default('/etc/lab-agent/github-app.pem'),
  LAB_VAULT_REPO: z.string().regex(/^[\w.-]+$/, 'must be a bare repository name').default('petedio-vault'),
});

export interface LabConfig {
  port: number;
  askToken: string;
  model: string;
  ollama: { url: string; numCtx: number };
  /** petedio-llm, when both its URL and token are set. Null keeps Ollama direct. */
  llmGateway: { url: string; token: string } | null;
  /** run_check planner's bearer for the gateway's POST /v1/proposals (PET-1321). */
  proveProposalToken: string | null;
  /** null until LAB_LLM_DOOR_TOKEN is set; the URL is the gateway's. */
  llmDoor: { url: string; token: string } | null;
  /** The nightly Hippocampus tidy; null leaves it off. */
  hippocampusTidy: { baseUrl: string; tidyToken: string; at: string } | null;
  logDigest: { mode: 'off' | 'on'; at: string };
  proxmox: { baseUrl: string; tokenId: string; tokenSecret: string; caPem: string };
  kuma: { baseUrl: string; slug: string };
  clones: { vault: string; iac: string; mediaIac: string };
  github: { appId: string; installationId: string; privateKeyPem: string; vaultRepo: string };
  vault: { addr: string; token: string; caPem: string };
  deskHealthUrl: string;
  /** null while no Plane token is set. */
  plane: { baseUrl: string; workspace: string; identifiers: string[]; token: string } | null;
  /** null while no search token is set. */
  search: { baseUrl: string; token: string; rerank: boolean } | null;
  /** null while no Hippocampus token is set. */
  hippocampus: { baseUrl: string; token: string } | null;
  /** null while no doctor token is set. */
  doctor: { baseUrl: string; token: string } | null;
  /** null while no token is set: the MCP then offers no Codex review tools. */
  codexReview: { url: string; token: string } | null;
  trace: { url: string; secret: string } | null;
  /** Reflex's /v1/tracker, for get_glance. */
  trackerUrl: string;
  /** LAB_GLANCE_JOBS_PROJECT. */
  glanceJobsProject: string;
  /** null while no path is set: the MCP then offers no get_alert. */
  alertLogPath: string | null;
  /** null while no URL is set: the MCP then offers no log tools. */
  loki: { baseUrl: string } | null;
  /** null while no URL is set: the MCP then offers no query_metrics. */
  prometheus: { baseUrl: string } | null;
  /** The toolkits the media assistant offers (LAB_MEDIA_TOOLKITS). Every kit when unset. */
  mediaToolkits: string[];
  /** LAB_MACHINE: off, shadow or on. */
  machine: 'off' | 'shadow' | 'on';
  /** LAB_MACHINE_PROPOSE: off or on. */
  machinePropose: 'off' | 'on';
  /** LAB_SKILL_ALERT: off or on. */
  skillAlert: 'off' | 'on';
  /** LAB_SKILL_SCENE: off or on. */
  skillScene: 'off' | 'on';
  /** null while the render queue is off. */
  render: { host: string; port: number; peer: string } | null;
  /** LAB_SKILL_BRIEF and LAB_BRIEF_IGNORE_VMIDS. */
  skillBrief: { mode: 'off' | 'on'; ignoreVmids: number[] };
  /** null while LAB_METRICS_HOST is unset: /metrics then answers on loopback only. */
  metrics: { host: string; port: number; peer: string } | null;
  /** null while no tracerr token is set: the media assistant then answers 404. */
  tracerr: { baseUrl: string; token: string } | null;
  /** null while no Bazarr key is set: no subtitle tools, no subtitle action. */
  bazarr: { baseUrl: string; apiKey: string } | null;
  drift: { notifyUrl: string; notifyToken: string; at: string };
  /** null while the MCP door is off. */
  mcp: { host: string; port: number; peer: string; teamDomain: string; aud: string; emails: string[]; agents: Record<string, string> } | null;
}

export function loadLabConfig(env: Record<string, string | undefined>, readFile = (p: string) => readFileSync(p, 'utf8')): LabConfig {
  // An empty variable means unset, so a template that renders "" still hits the default or the error.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([k, v]) => k.startsWith('LAB_') && v !== ''));
  const parsed = EnvSchema.safeParse(cleaned);
  if (!parsed.success) {
    // Names and rules only, never values: a token can be one of the failing fields.
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`lab-agent settings are invalid: ${issues}`);
  }
  const e = parsed.data;
  if (e.LAB_NOTIFY_TOKEN === e.LAB_ASK_TOKEN) {
    throw new Error('lab-agent settings are invalid: LAB_NOTIFY_TOKEN must differ from LAB_ASK_TOKEN');
  }
  const read = (name: string, path: string) => {
    try {
      return readFile(path);
    } catch (err) {
      throw new Error(`lab-agent cannot read ${name} ${path}: ${(err as Error).message}`);
    }
  };
  const caPem = read('LAB_PVE_CA_FILE', e.LAB_PVE_CA_FILE);
  const vaultCa = read('LAB_VAULT_CA_FILE', e.LAB_VAULT_CA_FILE);

  let mcp: LabConfig['mcp'] = null;
  if (e.LAB_ACCESS_AUD) {
    const emails = (e.LAB_ACCESS_EMAILS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    let agents: Record<string, string>;
    try {
      agents = parseAgents(e.LAB_ACCESS_AGENTS);
    } catch (err) {
      throw new Error(`lab-agent settings are invalid: LAB_ACCESS_AGENTS: ${(err as Error).message}`);
    }
    const missing = [
      !e.LAB_MCP_HOST && 'LAB_MCP_HOST',
      !e.LAB_ACCESS_TEAM_DOMAIN && 'LAB_ACCESS_TEAM_DOMAIN',
      emails.length === 0 && Object.keys(agents).length === 0 && 'LAB_ACCESS_EMAILS or LAB_ACCESS_AGENTS',
    ].filter(Boolean);
    if (missing.length) throw new Error(`lab-agent settings are invalid: LAB_ACCESS_AUD is set, so ${missing.join(', ')} must be too`);
    if (e.LAB_MCP_PORT === e.LAB_PORT) throw new Error('lab-agent settings are invalid: LAB_MCP_PORT must differ from LAB_PORT');
    mcp = { host: e.LAB_MCP_HOST!, port: e.LAB_MCP_PORT, peer: e.LAB_MCP_PEER, teamDomain: e.LAB_ACCESS_TEAM_DOMAIN!, aud: e.LAB_ACCESS_AUD, emails, agents };
  }
  if (e.LAB_METRICS_HOST) {
    if (e.LAB_METRICS_PORT === e.LAB_PORT) throw new Error('lab-agent settings are invalid: LAB_METRICS_PORT must differ from LAB_PORT');
    if (mcp && e.LAB_METRICS_PORT === e.LAB_MCP_PORT) throw new Error('lab-agent settings are invalid: LAB_METRICS_PORT must differ from LAB_MCP_PORT');
  }
  if (e.LAB_SKILL_SCENE === 'on' && !e.LAB_LOKI_URL) throw new Error('lab-agent settings are invalid: LAB_SKILL_SCENE is on, so LAB_LOKI_URL must be set');
  if (e.LAB_RENDER_HOST) {
    const taken = [e.LAB_PORT, ...(mcp ? [e.LAB_MCP_PORT] : []), ...(e.LAB_METRICS_HOST ? [e.LAB_METRICS_PORT] : [])];
    if (taken.includes(e.LAB_RENDER_PORT)) throw new Error('lab-agent settings are invalid: LAB_RENDER_PORT must differ from the other lab-agent ports');
  }
  let privateKeyPem: string;
  try {
    privateKeyPem = readFile(e.LAB_GITHUB_APP_KEY_FILE);
  } catch (err) {
    throw new Error(`lab-agent cannot read LAB_GITHUB_APP_KEY_FILE ${e.LAB_GITHUB_APP_KEY_FILE}: ${(err as Error).message}`);
  }
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(privateKeyPem)) {
    throw new Error(`lab-agent settings are invalid: LAB_GITHUB_APP_KEY_FILE ${e.LAB_GITHUB_APP_KEY_FILE} holds no PEM private key`);
  }
  // The job board is opened to a count only. Listing it for get_plane_item would expose its titles.
  if (e.LAB_PLANE_PROJECTS.split(',').includes(e.LAB_GLANCE_JOBS_PROJECT)) {
    throw new Error(`lab-agent settings are invalid: LAB_PLANE_PROJECTS must not list LAB_GLANCE_JOBS_PROJECT ${e.LAB_GLANCE_JOBS_PROJECT}`);
  }
  return {
    port: e.LAB_PORT,
    askToken: e.LAB_ASK_TOKEN,
    model: e.LAB_MODEL ?? 'qwen3:8b',
    ollama: { url: e.LAB_OLLAMA_URL.replace(/\/$/, ''), numCtx: e.LAB_OLLAMA_NUM_CTX },
    llmGateway: gatewayFromEnv(e.LAB_LLM_GATEWAY_URL, e.LAB_LLM_GATEWAY_TOKEN, e.LAB_LLM_GATEWAY_JOBS),
    proveProposalToken: e.LAB_PROVE_PROPOSAL_TOKEN?.trim() || null,
    llmDoor: doorFromEnv(e.LAB_LLM_GATEWAY_URL, e.LAB_LLM_DOOR_TOKEN),
    proxmox: { baseUrl: e.LAB_PVE_URL, tokenId: e.LAB_PVE_TOKEN_ID, tokenSecret: e.LAB_PVE_TOKEN_SECRET, caPem },
    kuma: { baseUrl: e.LAB_KUMA_URL, slug: e.LAB_KUMA_SLUG },
    clones: { vault: e.LAB_VAULT_CLONE, iac: e.LAB_IAC_CLONE, mediaIac: e.LAB_MEDIA_IAC_CLONE },
    github: {
      appId: e.LAB_GITHUB_APP_ID,
      installationId: e.LAB_GITHUB_APP_INSTALLATION_ID,
      privateKeyPem,
      vaultRepo: e.LAB_VAULT_REPO,
    },
    vault: { addr: e.LAB_VAULT_ADDR, token: e.LAB_VAULT_TOKEN, caPem: vaultCa },
    deskHealthUrl: e.LAB_DESK_HEALTH_URL,
    plane: e.LAB_PLANE_TOKEN
      ? { baseUrl: e.LAB_PLANE_URL, workspace: e.LAB_PLANE_WORKSPACE, identifiers: e.LAB_PLANE_PROJECTS.split(','), token: e.LAB_PLANE_TOKEN }
      : null,
    hippocampusTidy: e.LAB_HIPPOCAMPUS_TIDY_TOKEN ? { baseUrl: e.LAB_HIPPOCAMPUS_URL.replace(/\/$/, ''), tidyToken: e.LAB_HIPPOCAMPUS_TIDY_TOKEN, at: e.LAB_HIPPOCAMPUS_TIDY_AT } : null,
    hippocampus: e.LAB_HIPPOCAMPUS_TOKEN ? { baseUrl: e.LAB_HIPPOCAMPUS_URL.replace(/\/$/, ''), token: e.LAB_HIPPOCAMPUS_TOKEN } : null,
    doctor: e.LAB_DOCTOR_TOKEN ? { baseUrl: e.LAB_DOCTOR_URL.replace(/\/$/, ''), token: e.LAB_DOCTOR_TOKEN } : null,
    search: e.LAB_SEARCH_TOKEN ? { baseUrl: e.LAB_SEARCH_URL.replace(/\/$/, ''), token: e.LAB_SEARCH_TOKEN, rerank: e.LAB_SEARCH_RERANK === 'on' } : null,
    trackerUrl: e.LAB_TRACKER_URL,
    glanceJobsProject: e.LAB_GLANCE_JOBS_PROJECT,
    trace: e.LAB_TRACE_URL && e.LAB_TRACE_SECRET ? { url: e.LAB_TRACE_URL, secret: e.LAB_TRACE_SECRET } : null,
    codexReview: e.LAB_CODEX_REVIEW_TOKEN ? { url: e.LAB_CODEX_REVIEW_URL, token: e.LAB_CODEX_REVIEW_TOKEN } : null,
    alertLogPath: e.LAB_ALERT_LOG_PATH ?? null,
    logDigest: { mode: e.LAB_LOG_DIGEST, at: e.LAB_LOG_DIGEST_AT },
    loki: e.LAB_LOKI_URL ? { baseUrl: e.LAB_LOKI_URL.replace(/\/$/, '') } : null,
    prometheus: e.LAB_PROMETHEUS_URL ? { baseUrl: e.LAB_PROMETHEUS_URL.replace(/\/$/, '') } : null,
    mediaToolkits: parseToolkits(e.LAB_MEDIA_TOOLKITS),
    machine: e.LAB_MACHINE,
    machinePropose: e.LAB_MACHINE_PROPOSE,
    skillAlert: e.LAB_SKILL_ALERT,
    skillScene: e.LAB_SKILL_SCENE,
    render: e.LAB_RENDER_HOST ? { host: e.LAB_RENDER_HOST, port: e.LAB_RENDER_PORT, peer: e.LAB_RENDER_PEER } : null,
    skillBrief: { mode: e.LAB_SKILL_BRIEF, ignoreVmids: e.LAB_BRIEF_IGNORE_VMIDS ? e.LAB_BRIEF_IGNORE_VMIDS.split(',').map(Number) : [] },
    metrics: e.LAB_METRICS_HOST ? { host: e.LAB_METRICS_HOST, port: e.LAB_METRICS_PORT, peer: e.LAB_METRICS_PEER } : null,
    tracerr: e.LAB_MTRACE_TOKEN ? { baseUrl: e.LAB_MTRACE_URL.replace(/\/$/, ''), token: e.LAB_MTRACE_TOKEN } : null,
    bazarr: e.LAB_BAZARR_KEY ? { baseUrl: e.LAB_BAZARR_URL.replace(/\/$/, ''), apiKey: e.LAB_BAZARR_KEY } : null,
    drift: { notifyUrl: e.LAB_NOTIFY_URL, notifyToken: e.LAB_NOTIFY_TOKEN, at: e.LAB_DRIFT_AT },
    mcp,
  };
}

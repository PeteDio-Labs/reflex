/**
 * Barrier: the one door an agent's key opens (CHG-0032). An agent holds one bearer token. Barrier
 * proves who it is, offers only the tools its permission list grants, and runs them with the lab's
 * own service credentials, so the agent never holds a service key.
 *
 * It runs as its own process on its own host, with its own read-only credentials (src/barrier/main.ts).
 * It listens on 127.0.0.1 only: `tailscale serve` on that host puts it on the tailnet with a trusted
 * certificate.
 *
 * ⚠ DEFAULT DENY. A tool is reachable only when a service below names it, the caller is granted that
 * service, and the tool is read-only. A `write` level adds the only two writes: a message into the shared journal
 * space, and a request for one movie or show (capped at REQUESTS_PER_DAY).
 * A new lab tool reaches no agent until someone adds it here.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { callTool, inputJsonSchema, tierOf, type LabTool } from '../lab/tools/types.js';

/** The services a permission list can name, and the read tools behind each. */
export const BARRIER_SERVICES = {
  health: ['check_monitors', 'list_guests', 'get_guest', 'list_backup_jobs'],
  media: ['find_in_library', 'trace_request', 'list_queue', 'list_queue_errors', 'diagnose_dead_download', 'check_vpn', 'get_now_playing'],
  search: ['search_knowledge'],
  plane: ['get_plane_item', 'list_plane_projects'],
  journal: ['read_messages'],
} as const satisfies Record<string, readonly string[]>;

/**
 * The write tools a `write` level adds, by service. In the shared journal space (PET-1286) the journal
 * service itself limits the caller to its own tag, so this cannot reach Claude's journal. On media,
 * tracerr limits the `barrier` caller to `request_media`, so it cannot delete, replace or update.
 */
const BARRIER_WRITE_TOOLS: Partial<Record<keyof typeof BARRIER_SERVICES, readonly string[]>> = { media: ['request_media'], journal: ['send_message'] };

export type BarrierService = keyof typeof BARRIER_SERVICES;

const CALLER = /^[a-z][a-z0-9-]{1,30}$/;
const MIN_TOKEN = 32;
const MAX_BODY_BYTES = 8 * 1024;
const CALLS_PER_MINUTE = 30;
/** Live media requests per caller in 24 hours, because each one can fill disk. In memory: a restart clears it. */
const REQUESTS_PER_DAY = 10;

export interface BarrierConfig {
  port: number;
  callers: Array<{ name: string; digest: Buffer; services: BarrierService[]; writes: BarrierService[] }>;
}

const sha = (s: string) => createHash('sha256').update(s).digest();
/**
 * The search sources a caller may name. Never Claude's journal, and never Plane: petedio-search indexes
 * more projects than Barrier's allowlist, so Plane is read only through get_plane_item.
 */
const SEARCH_SOURCES = ['vault', 'repo'] as const;
export const invalid = (why: string) => new Error(`barrier settings are invalid: ${why}`);

/**
 * BARRIER_TOKENS is `name=token,name2=token2`. BARRIER_GRANTS is JSON,
 * `{"name":{"media":"read","plane":"off"}}`. Both are required. Any doubt stops startup: a skipped
 * entry would leave an agent with a permission nobody can see. No message carries a token.
 */
export function loadBarrierConfig(env: Record<string, string | undefined>): BarrierConfig {
  const rawTokens = env.BARRIER_TOKENS?.trim();
  const rawGrants = env.BARRIER_GRANTS?.trim();
  if (!rawTokens) throw invalid('BARRIER_TOKENS is not set');
  if (!rawGrants) throw invalid('BARRIER_GRANTS is not set');

  let grants: unknown;
  try {
    grants = JSON.parse(rawGrants);
  } catch {
    throw invalid('BARRIER_GRANTS is not JSON');
  }
  if (typeof grants !== 'object' || grants === null || Array.isArray(grants)) throw invalid('BARRIER_GRANTS must be an object');

  const callers: BarrierConfig['callers'] = [];
  const seenTokens = new Set<string>();
  for (const [n, part] of rawTokens.split(',').entries()) {
    const i = part.indexOf('=');
    // An entry with no "=" may be a bare token, so name only its position.
    if (i < 1) throw invalid(`BARRIER_TOKENS entry ${n + 1} is not in name=token form`);
    const name = part.slice(0, i).trim();
    const token = part.slice(i + 1).trim();
    if (!CALLER.test(name)) throw invalid(`BARRIER_TOKENS entry ${n + 1} has a bad caller name`);
    if (token.length < MIN_TOKEN) throw invalid(`BARRIER_TOKENS: the token for ${name} is under ${MIN_TOKEN} characters`);
    const digest = sha(token);
    if (callers.some((c) => c.name === name)) throw invalid(`BARRIER_TOKENS names ${name} twice`);
    if (seenTokens.has(digest.toString('hex'))) throw invalid(`BARRIER_TOKENS: ${name} shares a token with another caller`);
    seenTokens.add(digest.toString('hex'));

    if (!Object.hasOwn(grants, name)) throw invalid(`BARRIER_GRANTS has no entry for ${name}`);
    const entry = (grants as Record<string, unknown>)[name];
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw invalid(`BARRIER_GRANTS: ${name} must be an object`);
    const services: BarrierService[] = [];
    const writes: BarrierService[] = [];
    for (const [service, level] of Object.entries(entry)) {
      if (!Object.hasOwn(BARRIER_SERVICES, service)) throw invalid(`BARRIER_GRANTS: ${name} names no such service: ${service}`);
      // `write` exists only where a service has a write tool. Anywhere else it is refused, not downgraded.
      const writable = Object.hasOwn(BARRIER_WRITE_TOOLS, service);
      if (level !== 'read' && level !== 'off' && !(level === 'write' && writable)) {
        throw invalid(`BARRIER_GRANTS: ${name}.${service} must be read${writable ? ', write' : ''} or off`);
      }
      if (level !== 'off') services.push(service as BarrierService);
      if (level === 'write') writes.push(service as BarrierService);
    }
    callers.push({ name, digest, services, writes });
  }
  const unknown = Object.keys(grants).filter((g) => !callers.some((c) => c.name === g));
  if (unknown.length) throw invalid(`BARRIER_GRANTS names callers with no token: ${unknown.join(', ')}`);

  const port = Number(env.BARRIER_PORT ?? 3021);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalid('BARRIER_PORT is not a port');
  return { port, callers };
}

export interface BarrierDeps {
  config: BarrierConfig;
  /** Every tool Barrier may draw from. Only the ones a caller's grant names are reachable. */
  tools: Map<string, LabTool>;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
  now?: () => number;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

export function createBarrierHandler(deps: BarrierDeps): (req: Request) => Promise<Response> {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? Date.now;
  const recent = new Map<string, number[]>();
  const requested = new Map<string, number[]>();

  const identify = (req: Request) => {
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
    if (!bearer) return null;
    const got = sha(bearer);
    // Every entry is compared, so timing does not show which caller matched.
    let found: BarrierConfig['callers'][number] | null = null;
    for (const c of deps.config.callers) if (timingSafeEqual(got, c.digest)) found = c;
    return found;
  };

  const granted = ({ services, writes }: BarrierConfig['callers'][number]) => {
    const out = new Map<string, LabTool>();
    for (const service of services) {
      for (const name of BARRIER_SERVICES[service]) {
        const tool = deps.tools.get(name);
        // A tool this host has no settings for is absent, and this list never offers a write tool.
        if (tool && tierOf(tool) === 'read') out.set(name, tool);
      }
      if (!writes.includes(service)) continue;
      for (const name of BARRIER_WRITE_TOOLS[service] ?? []) {
        const tool = deps.tools.get(name);
        if (tool) out.set(name, tool);
      }
    }
    return out;
  };

  // `cost` is the reads a request makes upstream, so ten Plane keys count as ten calls.
  const overLimit = (caller: string, cost: number) => {
    const since = now() - 60_000;
    const calls = (recent.get(caller) ?? []).filter((t) => t > since);
    const over = calls.length + cost > CALLS_PER_MINUTE;
    if (!over) for (let i = 0; i < cost; i++) calls.push(now());
    recent.set(caller, calls);
    return over;
  };

  const overDailyRequests = (caller: string) => {
    const since = now() - 86_400_000;
    const made = (requested.get(caller) ?? []).filter((t) => t > since);
    const over = made.length >= REQUESTS_PER_DAY;
    if (!over) made.push(now());
    requested.set(caller, made);
    return over;
  };

  const tooMany = (caller: string) => {
    log('barrier refused', { caller, status: 429 });
    return json({ error: `over ${CALLS_PER_MINUTE} calls a minute` }, 429);
  };

  return async (req) => {
    const { pathname } = new URL(req.url);
    if (req.method === 'GET' && pathname === '/health') return json({ status: 'ok' });

    const caller = identify(req);
    if (!caller) {
      log('barrier refused', { status: 401 });
      return json({ error: 'unauthorized' }, 401);
    }
    if (overLimit(caller.name, 1)) return tooMany(caller.name);
    const tools = granted(caller);

    if (pathname === '/api/tools' && req.method === 'GET') {
      log('barrier list', { caller: caller.name, tools: tools.size });
      return json({
        caller: caller.name,
        services: caller.services,
        tools: [...tools.values()].map((t) => ({ name: t.name, description: t.description, input_schema: inputJsonSchema(t.input) })),
      });
    }

    const name = /^\/api\/tool\/([a-z_]+)$/.exec(pathname)?.[1];
    if (!name || req.method !== 'POST') return json({ error: 'not found' }, 404);
    const tool = tools.get(name);
    if (!tool) {
      // The same answer for a tool that does not exist and one not granted.
      log('barrier refused', { caller: caller.name, status: 403 });
      return json({ error: 'that tool is not granted to you' }, 403);
    }

    if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return json({ error: 'body too large' }, 413);
    const text = await req.text();
    if (Buffer.byteLength(text) > MAX_BODY_BYTES) return json({ error: 'body too large' }, 413);
    let input: unknown = {};
    if (text.trim()) {
      try {
        input = JSON.parse(text);
      } catch {
        return json({ error: 'body is not JSON' }, 400);
      }
    }
    const parsed = tool.input.safeParse(input);
    // An object schema drops an unknown key, and the kit then refuses it. Refuse it here, as the caller's fault.
    const extraKey = parsed.success && Object.keys(input as object).some((k) => !Object.hasOwn(parsed.data as object, k));
    if (!parsed.success || extraKey) return json({ error: 'the input does not match this tool; read input_schema at /api/tools' }, 400);
    const fields = parsed.data as { source?: string; keys?: string[] };

    if (name === 'search_knowledge') {
      // One search covers the vault, Plane, digests and Claude's journal, so the source is required.
      const allowed: readonly string[] = SEARCH_SOURCES;
      if (!fields.source || !allowed.includes(fields.source)) return json({ error: `set source to one of: ${allowed.join(', ')}` }, 403);
    }
    const extra = name === 'get_plane_item' ? (fields.keys?.length ?? 1) - 1 : 0;
    if (extra > 0 && overLimit(caller.name, extra)) return tooMany(caller.name);

    // A search and a dry run file nothing, so only a live request counts.
    const live = name === 'request_media' && (parsed.data as { tmdb_id?: number; dry_run?: boolean });
    if (live && live.tmdb_id !== undefined && live.dry_run !== true && overDailyRequests(caller.name)) {
      log('barrier refused', { caller: caller.name, status: 429 });
      return json({ error: `over ${REQUESTS_PER_DAY} media requests in 24 hours; ask Pedro` }, 429);
    }

    const result = await callTool(tool, input);
    // Names and outcomes only: an input can carry a title or a query, and an output is lab data.
    log('barrier call', { caller: caller.name, tool: name, ok: result.ok });
    return json(result, result.ok ? 200 : 502);
  };
}

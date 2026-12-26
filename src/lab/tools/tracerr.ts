/**
 * The media tools (PET-869): tracerr's fifteen read-only tools as lab tools, so the media
 * assistant's Qwen loop can ask "where is X stuck" and read the verdict tracerr computed.
 *
 * tracerr picks nothing here. The model picks a tool by its description and tracerr's
 * backend decides the verdict (vault Systems/tracerr.md, "The router picks; the backend
 * decides"), so a wrong answer is an tracerr bug, not a prompt to retune.
 *
 * ⚠ THE ARGUMENT SCHEMAS ARE COPIED FROM media-control/src/tools.ts (skill `tracerr`). They
 * can drift when tracerr changes, so scripts/media-probe.ts compares this list with the live
 * `GET /api/tools` and fails on any difference.
 *
 * ⚠ `{ok:false}` FROM tracerr IS A FINDING, NOT A TOOL FAILURE. tracerr answers HTTP 200 with
 * `{ok:false, error}` when it cannot read a backend ("sonarr is not answering"). The tool
 * returns that text as data so the model reports it. A non-2xx, a non-JSON body or an
 * unreachable tracerr throws, because then tracerr itself did not answer.
 *
 * ⚠ READ-ONLY BY CONSTRUCTION. Only POST /api/tool/<name> for the fifteen names below is
 * called. tracerr has no write tool, and this module has no other route.
 */
import { z } from 'zod';
import { fetchWithTimeout, LabToolError, type LabTool } from './types.js';
import { outboundRequestIdHeaders } from '../../utils/requestId.js';

export interface TracerrConfig {
  /** Such as http://192.168.50.237:8237 (237 reaches itself through the `lo` allowlist rule). */
  baseUrl: string;
  token: string;
  /** list_partial_files reads 175 files and took 22 s in MED-3, so the default leaves room. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const title = (required: boolean) => {
  const s = z.string().min(1).max(200).describe('The title, such as "Survivor"');
  return required ? s : s.optional();
};

interface Spec {
  name: string;
  description: string;
  input: z.ZodObject<z.ZodRawShape>;
}

export const TRACERR_SPECS: Spec[] = [
  {
    name: 'find_in_library',
    description: 'What is in the library: "do I have X", "how many seasons", "is X complete". With no title, a whole-library summary.',
    input: z.object({ title: title(false) }),
  },
  {
    name: 'trace_request',
    description: 'Where one named title is, and why it is missing or not in Plex. Use it for any named title, even when the question mentions Plex.',
    input: z.object({
      title: title(true),
      season: z.number().int().min(0).max(100).optional(),
      episode: z.number().int().min(0).max(1000).optional(),
    }),
  },
  { name: 'list_queue', description: 'Everything downloading or waiting to import, including torrents added by hand, with progress, speed and ETA, then the latest finished downloads. Use it for "how long until it is downloaded" and "latest downloads".', input: z.object({}) },
  { name: 'list_queue_errors', description: 'Queue items that fail, block, stick or fail to import, with each message.', input: z.object({}) },
  { name: 'diagnose_dead_download', description: 'Why individual torrents do not move: seed counts and tracker messages. Check check_vpn first when everything is at zero seeds.', input: z.object({}) },
  {
    name: 'check_vpn',
    description: "Whether the VPN tunnel is up, whether traffic leaks onto the house IP, and whether the forwarded port matches qBittorrent's. Use it when every download stalls at once.",
    input: z.object({}),
  },
  { name: 'check_seerr_drift', description: 'What seerr claims against what Sonarr and Radarr hold on disk. The arr apps are ground truth.', input: z.object({}) },
  { name: 'get_now_playing', description: 'Plex as a whole: who is watching, which libraries exist, whether it answers. Not a title lookup.', input: z.object({}) },
  {
    name: 'check_storage_pools',
    description: 'State of the ZFS pools on pve02 (media and downloads), read from inside the plex guest. Use it when many titles fail to play at once, or to check the pools after the USB enclosure reset. Not for one named title. It reports the pool state, not free space.',
    input: z.object({}),
  },
  {
    name: 'check_disk_space',
    description: 'Free space on the volumes Sonarr and Radarr can see, such as the library and download disks, with a low or critical verdict. Use it for "how much space is left" and "is the disk full". Not for ZFS pool state and not for one title.',
    input: z.object({}),
  },
  {
    name: 'check_mounts',
    description: 'Whether the arr guests can list their NFS mounts (library and downloads) inside 5 seconds. Use it after a power outage or when imports hang or fail. Not for ZFS pool state (check_storage_pools).',
    input: z.object({}),
  },
  {
    name: 'diagnose_missing',
    description: "One bundle for 'why is X missing' or 'why did nothing download': indexer backoff, queue errors, VPN, disk space and mount health, each read and reported, plus the title's trace when one is named. Use it when a title or episode never arrived and the cause is unknown. For one named title's stage alone use trace_request.",
    input: z.object({ title: title(false) }),
  },
  {
    name: 'check_indexers',
    description: "Prowlarr's indexers: which are enabled, which are backed off after failures, and its health warnings. Use it for \"are the indexers working\" and \"why is search returning nothing\". Not for a stuck download.",
    input: z.object({}),
  },
  { name: 'check_app_versions', description: 'Which of Sonarr, Radarr and Prowlarr have an update available. It does not cover Plex, qBittorrent, seerr or Bazarr.', input: z.object({}) },
  {
    name: 'list_partial_files',
    description: 'Imported episode files that are mostly zero bytes. With no title, files Sonarr imported in the last 14 days. It takes about 20 seconds.',
    input: z.object({ title: title(false) }),
  },
];

export function tracerrTools(cfg: TracerrConfig): LabTool[] {
  return TRACERR_SPECS.map((spec) => ({
    name: spec.name,
    description: spec.description,
    input: spec.input,
    // The model passes `title` to no-argument tools. tracerr is read-only, so drop that key only.
    ...(Object.keys(spec.input.shape).includes('title') ? {} : { ignoredKeys: ['title'] }),
    async run(args: Record<string, unknown>) {
      const url = `${cfg.baseUrl.replace(/\/$/, '')}/api/tool/${spec.name}`;
      const res = await fetchWithTimeout(
        cfg.fetch ?? fetch,
        url,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json', ...outboundRequestIdHeaders() },
          body: JSON.stringify(args),
          redirect: 'error',
        },
        cfg.timeoutMs ?? 40_000,
        'tracerr',
      );
      if (res.status === 401 || res.status === 403) throw new LabToolError(`tracerr refused the Pulse token (HTTP ${res.status})`);
      if (res.status === 404) throw new LabToolError(`tracerr has no tool named ${spec.name} (HTTP 404); the tool list has drifted`);
      if (res.status === 502) {
        // tracerr answers 502 with { ok: false, error } when a tool cannot read the stack (PET-638).
        let detail = '';
        try {
          const failed = (await res.json()) as { error?: unknown };
          if (typeof failed?.error === 'string') detail = `: ${failed.error.slice(0, 300)}`;
        } catch {
          // A 502 from a proxy has no JSON body; the status alone is the message.
        }
        throw new LabToolError(`tracerr could not run ${spec.name} (HTTP 502)${detail}`);
      }
      if (!res.ok) throw new LabToolError(`tracerr answered HTTP ${res.status} for ${spec.name}`);
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        throw new LabToolError(`tracerr answered ${spec.name} with a body that is not JSON`);
      }
      if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new LabToolError(`tracerr answered ${spec.name} with a body that is not an object`);
      const ok = (body as { ok?: unknown }).ok;
      return {
        source: `tracerr ${spec.name}${ok === false ? ' (tracerr reports a finding: ok=false)' : ''}`,
        data: body,
      };
    },
  }));
}

/**
 * POST one write tool to tracerr and return its text. Handles the HTTP and envelope failures the
 * same way for every write; the caller checks the sentence that says what tracerr did.
 * tracerr answers 403 unless Pulse's scope (petedio-iac mtrace_write_scopes) names the tool.
 */
async function tracerrWrite(cfg: TracerrConfig, tool: string, payload: Record<string, unknown>, what: string, caller = 'lab-agent'): Promise<string> {
  const res = await fetchWithTimeout(
    cfg.fetch ?? fetch,
    `${cfg.baseUrl.replace(/\/$/, '')}/api/tool/${tool}`,
    { method: 'POST', headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json', ...outboundRequestIdHeaders() }, body: JSON.stringify(payload), redirect: 'error' },
    cfg.timeoutMs ?? 40_000,
    'tracerr',
  );
  if (res.status === 401) throw new LabToolError('tracerr refused the Pulse token (HTTP 401)');
  if (res.status === 403) throw new LabToolError(`tracerr does not let ${caller} ${what}: ${caller} is not in its write callers for ${tool} (mtrace_write_scopes). Nothing ran.`);
  if (!res.ok) {
    // tracerr reports a failed write as HTTP 502 { ok: false, error }. Say why, so the answer can too.
    let why = '';
    try {
      const failed = (await res.json()) as { error?: unknown };
      if (typeof failed?.error === 'string') why = `: ${failed.error.slice(0, 300)}`;
    } catch {
      // A proxy error page has no JSON body; the status alone is the message.
    }
    throw new LabToolError(`tracerr answered HTTP ${res.status} to the ${what}${why}`);
  }
  // tracerr answers { ok, result: { tool, timing, text } } (petedio-media-control src/server.ts report()).
  let body: { ok?: unknown; result?: unknown; error?: unknown };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    throw new LabToolError(`tracerr answered the ${what} with a body that is not JSON`);
  }
  if (body.ok === false) throw new LabToolError(`tracerr refused the ${what}: ${String(body.error ?? 'no reason').slice(0, 300)}`);
  if (body.ok !== true) throw new LabToolError(`tracerr answered the ${what} without ok:true, so it is not reported as done`);
  const inner = body.result as { text?: unknown } | null;
  const text = typeof inner?.text === 'string' ? inner.text : undefined;
  if (!text) throw new LabToolError('tracerr accepted the call but said nothing about what it did, so it is not reported as done');
  return text;
}

/**
 * The write Pulse sends to tracerr for a download: `request_missing_search` for ONE title, optionally one season and
 * one kind. With `dryRun` it changes nothing and returns what tracerr would do.
 * Only POST /v1/media/act reaches it, after you tapped Confirm.
 */
export async function searchMissingViaTracerr(cfg: TracerrConfig, title: string, season?: number, opts: { kind?: 'series' | 'movie'; dryRun?: boolean } = {}): Promise<string> {
  if (!title.trim() || title.length > 200) throw new LabToolError('tracerr: the title must be 1 to 200 characters');
  if (season !== undefined && !(Number.isInteger(season) && season >= 0 && season <= 100)) throw new LabToolError('tracerr: season must be a whole number');
  const text = await tracerrWrite(cfg, 'request_missing_search', { title, ...(season !== undefined ? { season } : {}), ...(opts.kind ? { kind: opts.kind } : {}), dry_run: opts.dryRun === true }, 'search');
  // tracerr answers a refusal ("nothing was changed", "did not answer") as an ordinary result, so only its
  // acceptance sentence counts as a search that started.
  // A dry run says what it would do; only a live call must say the app accepted a search.
  if (opts.dryRun) {
    if (!/^Dry run: would ask/i.test(text)) throw new LabToolError(`tracerr would not run the search: ${text.slice(0, 300)}`);
    return text.slice(0, 400);
  }
  if (!/^(Sonarr|Radarr) accepted a search\b/.test(text)) throw new LabToolError(`tracerr did not start the search: ${text.slice(0, 300)}`);
  return text.slice(0, 400);
}

/** What tracerr's dry run names, carried into the confirmed call so a card cannot delete a file it did not show. */
export interface ReplacePreview {
  text: string;
  fileId: number;
  grabId: number;
  file: string | null;
  release: string;
}

/**
 * The dry run of `request_replace_movie`: nothing changes. The reply names the file and the release and ends with a
 * DETAILS line of JSON; a reply without it is refused, so no card is built without the ids it needs.
 */
export async function previewReplaceViaTracerr(cfg: TracerrConfig, title: string, year?: number): Promise<ReplacePreview> {
  if (!title.trim() || title.length > 200) throw new LabToolError('tracerr: the title must be 1 to 200 characters');
  const text = await tracerrWrite(cfg, 'request_replace_movie', { title, ...(year !== undefined ? { year } : {}), dry_run: true }, 'replacement');
  if (!/^Dry run: would delete/i.test(text)) throw new LabToolError(`tracerr would not replace the movie: ${text.slice(0, 300)}`);
  const m = /\nDETAILS (\{.*\})\s*$/s.exec(text);
  let d: { file_id?: unknown; grab_id?: unknown; file?: unknown; release?: unknown } = {};
  try {
    d = m ? JSON.parse(m[1]!) : {};
  } catch {
    // fall through to the refusal below
  }
  if (!Number.isInteger(d.file_id) || !Number.isInteger(d.grab_id) || typeof d.release !== 'string') {
    throw new LabToolError('tracerr answered the dry run without the file and release ids, so no card is offered');
  }
  return { text: text.slice(0, text.indexOf('\nDETAILS')).slice(0, 1200), fileId: d.file_id as number, grabId: d.grab_id as number, file: typeof d.file === 'string' ? d.file : null, release: d.release };
}

/**
 * The write Pulse sends to tracerr to replace a movie that downloaded as the wrong film:
 * `request_replace_movie` deletes that movie's one file, blocklists the release Radarr grabbed and searches again.
 * ⚠ IT DELETES A FILE. Only POST /v1/media/act reaches it, after you tapped Confirm. It names the file id and grab id
 * the card showed; tracerr refuses when either changed, and only a reply that says the file was deleted counts as done.
 */
export async function replaceMovieViaTracerr(cfg: TracerrConfig, title: string, target: { fileId: number; grabId: number; year?: number }): Promise<string> {
  if (!title.trim() || title.length > 200) throw new LabToolError('tracerr: the title must be 1 to 200 characters');
  if (!Number.isInteger(target.fileId) || !Number.isInteger(target.grabId)) throw new LabToolError('tracerr: a replacement needs the file and grab ids from the dry run');
  const text = await tracerrWrite(cfg, 'request_replace_movie', { title, ...(target.year !== undefined ? { year: target.year } : {}), expect_file_id: target.fileId, expect_grab_id: target.grabId, dry_run: false }, 'replacement');
  if (!/^Radarr accepted: deleted/.test(text)) throw new LabToolError(`tracerr did not replace the movie: ${text.slice(0, 400)}`);
  return text.slice(0, 600);
}

/** The Plex library sections a confirmed refresh may scan. */
export const PLEX_SECTIONS = ['Movies', 'TV Shows'] as const;
export type PlexSection = (typeof PLEX_SECTIONS)[number];

/**
 * The write Pulse sends to tracerr after you tapped Confirm: `request_plex_refresh` starts a scan of ONE library
 * section on both Plex servers. It deletes nothing. With `dryRun` it changes nothing and returns what it would scan.
 * ⚠ EVERY SERVER MUST ANSWER. tracerr prints one line per Plex server, and a scan that one server refused is a failure
 * here, so the card never says "refreshed" over a half-done scan.
 */
export async function refreshPlexViaTracerr(cfg: TracerrConfig, section: PlexSection, opts: { dryRun?: boolean } = {}): Promise<string> {
  if (!PLEX_SECTIONS.includes(section)) throw new LabToolError('tracerr: the Plex section must be Movies or TV Shows');
  const text = await tracerrWrite(cfg, 'request_plex_refresh', { section, dry_run: opts.dryRun === true }, 'refresh Plex');
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const want = opts.dryRun ? /Dry run: would start a Plex scan/ : /Plex accepted a scan/;
  if (lines.length === 0 || !lines.every((l) => want.test(l))) throw new LabToolError(`tracerr did not ${opts.dryRun ? 'plan' : 'start'} the Plex scan on every server: ${text.slice(0, 400)}`);
  return text.slice(0, 600);
}

/**
 * The write Pulse sends to tracerr after you tapped Confirm: `request_seerr_sync` starts seerr's availability-sync job
 * and no other. It takes no title. With `dryRun` it changes nothing and says whether the job is idle.
 * ⚠ It reports that the sync STARTED, not that it finished. A refusal (job running, job missing) throws, so a card never says "started" over a refusal.
 */
export async function seerrSyncViaTracerr(cfg: TracerrConfig, opts: { dryRun?: boolean } = {}): Promise<string> {
  const text = await tracerrWrite(cfg, 'request_seerr_sync', { dry_run: opts.dryRun === true }, "start seerr's availability sync");
  const want = opts.dryRun ? /Dry run: would start/ : /seerr accepted availability-sync/;
  if (!want.test(text)) throw new LabToolError(`tracerr did not ${opts.dryRun ? 'plan' : 'start'} seerr's availability sync: ${text.slice(0, 400)}`);
  return text.slice(0, 600);
}

/** What tracerr's dry run of `request_grab_release` names, carried into the confirmed call so a card cannot grab a release it did not show. */
export interface GrabPreview {
  text: string;
  guid: string;
  indexerId: number;
  release: string;
  seeders: number;
}

/**
 * The dry run of `request_grab_release`: nothing changes. The reply names the one release held only by the seeder
 * minimum and ends with a DETAILS line of JSON; a reply without it is refused, so no card is built without the ids it needs.
 */
export async function previewGrabViaTracerr(cfg: TracerrConfig, title: string): Promise<GrabPreview> {
  if (!title.trim() || title.length > 200) throw new LabToolError('tracerr: the title must be 1 to 200 characters');
  const text = await tracerrWrite(cfg, 'request_grab_release', { title, dry_run: true }, 'grab');
  if (!/^Dry run: would grab/i.test(text)) throw new LabToolError(`tracerr would not grab a release: ${text.slice(0, 300)}`);
  const m = /\nDETAILS (\{.*\})\s*$/s.exec(text);
  let d: { guid?: unknown; indexer_id?: unknown; release?: unknown; seeders?: unknown } = {};
  try {
    d = m ? JSON.parse(m[1]!) : {};
  } catch {
    // fall through to the refusal below
  }
  if (typeof d.guid !== 'string' || !d.guid || !Number.isInteger(d.indexer_id) || typeof d.release !== 'string' || !d.release || !Number.isInteger(d.seeders)) {
    throw new LabToolError('tracerr answered the dry run without the release ids, so no card is offered');
  }
  return { text: text.slice(0, text.indexOf('\nDETAILS')).slice(0, 1200), guid: d.guid, indexerId: d.indexer_id as number, release: d.release, seeders: d.seeders as number };
}

/**
 * The write Pulse sends to tracerr after you tapped Confirm: `request_grab_release` grabs ONE release that Radarr
 * rejected only for the seeder minimum. It overrides that rejection and nothing else. It names the guid and indexer the
 * card showed; tracerr refuses when either changed, and only a reply that says Radarr accepted the grab counts as done.
 */
export async function grabReleaseViaTracerr(cfg: TracerrConfig, title: string, target: { guid: string; indexerId: number }): Promise<string> {
  if (!title.trim() || title.length > 200) throw new LabToolError('tracerr: the title must be 1 to 200 characters');
  if (!target.guid || !Number.isInteger(target.indexerId)) throw new LabToolError('tracerr: a grab needs the guid and indexer from the dry run');
  const text = await tracerrWrite(cfg, 'request_grab_release', { title, expect_guid: target.guid, expect_indexer_id: target.indexerId, dry_run: false }, 'grab');
  if (!/^Radarr accepted: grabbed/.test(text)) throw new LabToolError(`tracerr did not grab the release: ${text.slice(0, 400)}`);
  return text.slice(0, 600);
}

const mediaRequestInput = z.strictObject({
  title: z.string().min(1).max(200).optional().describe('The title to search for, such as "Dune". Leave it out when you pass tmdb_id'),
  tmdb_id: z.number().int().min(1).optional().describe('The id a search returned. With it, the title is requested'),
  kind: z.enum(['movie', 'series']).optional().describe('Required with tmdb_id'),
  seasons: z.array(z.number().int().min(1).max(100)).min(1).max(10).optional().describe('Shows only: the season numbers to request'),
  dry_run: z.boolean().optional(),
});

/**
 * The one write an agent behind Barrier gets on media: tracerr's `request_media`, which files a seerr request.
 * A call with no tmdb_id only searches. tracerr words every refusal as "nothing was changed", and the agent reads it.
 */
export function requestMediaTool(cfg: TracerrConfig): LabTool {
  return {
    name: 'request_media',
    readOnly: false,
    description:
      'Request one new movie or show, which Radarr or Sonarr then downloads. First call it with title: it lists matches with their tmdb_id and requests nothing. Then call it with tmdb_id and kind (a show also needs seasons). Say it was requested only when the reply says seerr accepted it.',
    input: mediaRequestInput,
    async run(args: z.infer<typeof mediaRequestInput>) {
      const text = // The lookup and the request can take 20 s each, and a timeout here would not say whether seerr filed it.
      const text = await tracerrWrite({ timeoutMs: 55_000, ...cfg }, 'request_media', args, 'request media', 'barrier');
      return { source: 'tracerr request_media', data: { text: text.slice(0, 2000) } };
    },
  };
}

/** What tracerr's dry run of `request_blocklist` names, carried into the confirmed call so a card cannot remove items it did not show. */
export interface BlocklistPreview {
  text: string;
  queueIds: number[];
}

/**
 * The dry run of `request_blocklist`: nothing changes. The reply names the failing queue items of one title and ends
 * with a DETAILS line of JSON; a reply without it is refused, so no card is built without the ids it needs.
 */
export async function previewBlocklistViaTracerr(cfg: TracerrConfig, title: string): Promise<BlocklistPreview> {
  if (!title.trim() || title.length > 200) throw new LabToolError('tracerr: the title must be 1 to 200 characters');
  const text = await tracerrWrite(cfg, 'request_blocklist', { title, dry_run: true }, 'blocklist');
  if (!/^Dry run: would remove and blocklist/i.test(text)) throw new LabToolError(`tracerr would not blocklist: ${text.slice(0, 300)}`);
  const m = /\nDETAILS (\{.*\})\s*$/s.exec(text);
  let d: { queue_ids?: unknown } = {};
  try {
    d = m ? JSON.parse(m[1]!) : {};
  } catch {
    // fall through to the refusal below
  }
  const ids = d.queue_ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 5 || !ids.every((n) => Number.isInteger(n))) {
    throw new LabToolError('tracerr answered the dry run without the queue ids, so no card is offered');
  }
  return { text: text.slice(0, text.indexOf('\nDETAILS')).slice(0, 1200), queueIds: ids as number[] };
}

/**
 * The write Pulse sends to tracerr after you tapped Confirm: `request_blocklist` removes the failing queue items of ONE
 * title from qBittorrent and blocklists their releases, so the app searches again. It names the queue ids the card showed;
 * tracerr refuses when the failing set changed, and only a reply that says it accepted removal counts as done.
 */
export async function blocklistViaTracerr(cfg: TracerrConfig, title: string, queueIds: number[]): Promise<string> {
  if (!title.trim() || title.length > 200) throw new LabToolError('tracerr: the title must be 1 to 200 characters');
  if (queueIds.length === 0 || queueIds.length > 5 || !queueIds.every((n) => Number.isInteger(n))) throw new LabToolError('tracerr: a blocklist needs the queue ids from the dry run');
  const text = await tracerrWrite(cfg, 'request_blocklist', { title, expect_queue_ids: queueIds, dry_run: false }, 'blocklist');
  if (!/accepted removal and blocklisting of [1-9]/.test(text)) throw new LabToolError(`tracerr did not blocklist the release: ${text.slice(0, 400)}`);
  return text.slice(0, 600);
}

/**
 * Pulse's HTTP surface (PET-669). It listens on 127.0.0.1 only.
 *
 *   POST /v1/ask   {"question": "..."} with the ask bearer. Reflex's /lab command is the
 *                  one caller. Answers {answer, turns, toolCalls, incomplete, usage}.
 *   POST /v1/skill/scene  {"spec": {...}, "sinceDays": 3, "render": false} with the ask bearer (PET-1137). Adds the
 *                  lab's recent changes to a public 3D scene spec. 404 unless LAB_SKILL_SCENE is on.
 *   GET  /health   one flag per dependency: model, proxmox, vault clone, kuma. HTTP 503
 *                  unless every flag is up, so the deploy's assertion can fail on it.
 *   POST /v1/media/ask  {"question": "...", "history": [...]} with the ask bearer (PET-869).
 *                  The media assistant: the same loop over the media tools only. Absent
 *                  media tools, it answers 404, so an unconfigured host says so.
 *   POST /v1/media/act  {"kind": "series"|"movie", "id": 12} with the ask bearer (PET-869).
 *                  Runs the one write Pulse holds, a Bazarr subtitle search, after the
 *                  owner tapped Confirm in Discord. 404 without a Bazarr key.
 *   GET  /v1/backups  the newest backup copy per guest, read from Proxmox, with the ask bearer.
 *   GET  /v1/staging  the staging box's 24-hour clock state, with the ask bearer.
 *   POST /v1/drift/run  the nightly drift check, now, with the ask bearer (PET-671). It
 *                  answers with the run's outcome and DMs exactly as the nightly run does.
 *
 * ⚠ ONE QUESTION AT A TIME. Each answer spends from the lab-map cap, and Pedro is the only
 * asker, so a second request while one runs gets 429 instead of a second loop.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { runMachine, planOnly } from './machine/machine.js';
import { alertSkill } from './machine/alertSkill.js';
import { runSkill } from './machine/skills.js';
import { assembleScene, sceneSkill } from './machine/sceneSkill.js';
import { PublicSpec } from './machine/sceneSpec.js';
import type { RenderQueue } from './renderQueue.js';
import { PROPOSE_TOOL } from './tools/propose.js';
import { currentRequestId } from '../utils/requestId.js';
import { answerFromNotes, LAB_REMEMBERED, NOT_LIVE, routeQuestion, type NoteSearch, type Route } from './cue.js';
import { CONFIG_WORDS, REMEMBERED, labSubject, readSubject, subjectAnswer } from './labQuestion.js';
import { ask, ASK_DEADLINE_MS, MEDIA_SYSTEM_PROMPT, type AskResult, type CallModel } from './agent.js';
import { ModelError } from './ollama.js';
import type { DriftOutcome } from './drift.js';
import { LabToolError, type LabTool } from './tools/index.js';
import type { LabMetrics } from './metrics.js';
import type { StagingState } from './stagingClock.js';
import { acceptRequestId, withRequestId } from '../utils/requestId.js';

export type Check = () => Promise<string>;

const NO_USAGE = { input: 0, output: 0, cacheRead: 0 };

export interface LabServerDeps {
  askToken: string;
  tools: Map<string, LabTool>;
  callModel: CallModel;
  model: string;
  /** Each check resolves with a short detail, or throws with the reason it is down. */
  checks: Record<string, Check>;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
  /** Tests shorten it; production uses ASK_DEADLINE_MS. */
  deadlineMs?: number;
  /** The media assistant's tools (PET-869): tracerr and search. Absent, /v1/media/ask answers 404. */
  mediaTools?: Map<string, LabTool>;
  /** Cue: the notes search behind a DM question. Absent, every DM stays with the media assistant. */
  noteSearch?: (query: string, signal?: AbortSignal) => Promise<NoteSearch>;
  /** get_alert and list_posts over Reflex's alert log, for a question about an alert or a guest. */
  alertTools?: { getAlert: LabTool; listPosts: LabTool };
  /** LAB_SKILL_ALERT. Absent means off, and POST /v1/skill/alert answers 404. */
  skillAlert?: 'off' | 'on';
  /** LAB_SKILL_SCENE. Absent means off, and POST /v1/skill/scene answers 404. */
  skillScene?: 'off' | 'on';
  /** The one read the scene skill makes: what_changed, which needs Loki. */
  sceneTools?: Map<string, LabTool>;
  /** The render queue (PET-1174). Absent means off, and a scene asked with render answers 409. */
  renderQueue?: RenderQueue;
  /** Tests shorten it; production uses ALERT_SKILL_DEADLINE_MS. */
  skillDeadlineMs?: number;
  /** LAB_MACHINE. Absent means off. */
  machine?: 'off' | 'shadow' | 'on';
  /** LAB_MACHINE_PROPOSE. Absent means off: a write intent goes to the original loop. */
  machinePropose?: 'off' | 'on';
  /** The confirmed subtitle search (PET-869). Absent, /v1/media/act answers 404. */
  actBazarr?: (kind: 'series' | 'movie', id: number) => Promise<string>;
  /** The confirmed download search: tracerr's request_missing_search for one title. Absent, a download act answers 404. */
  actDownload?: (title: string, season?: number, kind?: 'series' | 'movie') => Promise<string>;
  /** The confirmed movie replacement: tracerr's request_replace_movie. Absent, a replace act answers 404. */
  actReplace?: (title: string, fileId: number, grabId: number, year?: number) => Promise<string>;
  /** The confirmed grab of one release held only by the seeder minimum: tracerr's request_grab_release. Absent, a grab_release act answers 404. */
  actGrabRelease?: (title: string, guid: string, indexerId: number) => Promise<string>;
  /** The confirmed removal of one title's failing downloads: tracerr's request_blocklist. Absent, a blocklist act answers 404. */
  actBlocklist?: (title: string, queueIds: number[]) => Promise<string>;
  /** The confirmed Plex library scan: tracerr's request_plex_refresh. Absent, a plex_refresh act answers 404. */
  actPlexRefresh?: (section: 'Movies' | 'TV Shows') => Promise<string>;
  /** The confirmed seerr availability sync: tracerr's request_seerr_sync. Absent, a seerr_sync act answers 404. */
  actSeerrSync?: () => Promise<string>;
  /** One drift run, single-flight (PET-671). Absent, POST /v1/drift/run answers 404. */
  runDrift?: () => Promise<DriftOutcome>;
  /** The staging clock's last state. Absent, GET /v1/staging answers 404. */
  stagingState?: () => StagingState | null;
  /** The newest backup copy per guest. Absent, GET /v1/backups answers 404. It throws when nothing was read. */
  backups?: () => Promise<unknown>;
  /** Media routing metrics. Absent, GET /metrics answers 404. */
  metrics?: LabMetrics;
}

/**
 * The reads take a few seconds and a warm model about one. A model that has to load first took 22 s on 2026-12-24,
 * past the old 20 s limit, so the DM got the code template. The hint is edited in after the DM is out, so a longer
 * wait delays no alert. Reflex waits a little longer than this.
 */
export const ALERT_SKILL_DEADLINE_MS = 45_000;
const AlertBody = z.object({ monitor: z.string().trim().min(1).max(200), detail: z.string().max(2000).default('') }).strict();
/** One feed read and one model call over at most 30 changes. */
export const SCENE_SKILL_DEADLINE_MS = 60_000;
const SceneBody = z
  .object({ spec: PublicSpec.refine((s) => s.events.length === 0 && s.nodes.length > 0, 'the base spec needs nodes and no events'), sinceDays: z.number().int().min(1).max(7).default(3), render: z.boolean().default(false) })
  .strict();
const AskBody = z.object({ question: z.string().trim().min(3).max(500) }).strict();
const MediaBody = z
  .object({
    question: z.string().trim().min(2).max(1500),
    history: z
      .array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(4000) }).strict())
      .max(12)
      .default([]),
  })
  .strict();
const ActBody = z.union([
  z.object({ kind: z.enum(['series', 'movie']), id: z.number().int().min(0).max(10_000_000) }).strict(),
  z.object({ action: z.literal('blocklist'), title: z.string().trim().min(1).max(200), queueIds: z.array(z.number().int().min(0)).min(1).max(5) }).strict(),
  z.object({ action: z.literal('grab_release'), title: z.string().trim().min(1).max(200), guid: z.string().min(1).max(500), indexerId: z.number().int().min(0) }).strict(),
  z.object({ action: z.literal('plex_refresh'), section: z.enum(['Movies', 'TV Shows']) }).strict(),
  z.object({ action: z.literal('seerr_sync') }).strict(),
  z.object({ action: z.literal('replace'), title: z.string().trim().min(1).max(200), fileId: z.number().int().min(0), grabId: z.number().int().min(0), year: z.number().int().min(1888).max(2200).optional() }).strict(),
  z.object({ action: z.literal('download'), title: z.string().trim().min(1).max(200), season: z.number().int().min(0).max(100).optional(), kind: z.enum(['series', 'movie']).optional() }).strict(),
]);
const CHECK_TIMEOUT_MS = 10_000;
/** The tools that read the lab as it is. A vault note, a Plane item or the git history is a record, not a check. */
const LIVE_TOOLS = new Set(['get_overview', 'list_guests', 'get_guest', 'list_backup_jobs', 'get_node_network', 'check_monitors', 'check_services', 'check_merge_desk', 'check_secrets']);

/** The /lab loop for a DM. A note it quotes stays out of the chat history, and notes alone are marked as not live. */
async function labAnswer(question: string, history: Array<{ role: 'user' | 'assistant'; content: string }>, deps: LabServerDeps, signal: AbortSignal): Promise<AskResult & { remember: string }> {
  const r = await ask(question, deps.tools, deps.callModel, deps.model, signal, { history });
  const readLive = r.toolCalls.some((t) => t.ok && LIVE_TOOLS.has(t.name));
  return { ...r, answer: readLive ? r.answer : `${r.answer}\n${NOT_LIVE}`, remember: LAB_REMEMBERED };
}

const digest = (s: string) => createHash('sha256').update(s).digest();

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

export async function runChecks(checks: Record<string, Check>): Promise<{ ok: boolean; checks: Record<string, { up: boolean; detail: string }> }> {
  const entries = await Promise.all(
    Object.entries(checks).map(async ([name, check]) => {
      try {
        const detail = await Promise.race([
          check(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no answer within ${CHECK_TIMEOUT_MS} ms`)), CHECK_TIMEOUT_MS)),
        ]);
        return [name, { up: true, detail }] as const;
      } catch (err) {
        return [name, { up: false, detail: (err as Error).message }] as const;
      }
    }),
  );
  return { ok: entries.length > 0 && entries.every(([, c]) => c.up), checks: Object.fromEntries(entries) };
}

export function createLabHandler(deps: LabServerDeps): (req: Request) => Promise<Response> {
  const log = deps.log ?? (() => {});
  const want = digest(deps.askToken);
  let busy = false;
  let skillBusy = false;
  let sceneBusy = false;
  const authorized = (req: Request) => {
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1] ?? '';
    return Boolean(bearer) && timingSafeEqual(digest(bearer), want);
  };

  let shadowAbort: AbortController | undefined;
  const handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);

    if (url.pathname === '/v1/drift/run' && deps.runDrift) {
      if (req.method !== 'POST') return json({ error: 'use POST' }, 405);
      if (!authorized(req)) return json({ error: 'unauthorized' }, 401);
      // runDrift is single-flight: a call during a run waits for that run's outcome.
      // 502 when the run examined nothing or its DM was not delivered, so a caller that
      // reads only the status never mistakes either for a clean run.
      const outcome = await deps.runDrift();
      return json(outcome, outcome.kind === 'read-failed' || outcome.delivered === false ? 502 : 200);
    }

    if (url.pathname === '/v1/backups' && deps.backups) {
      if (req.method !== 'GET') return json({ error: 'use GET' }, 405);
      if (!authorized(req)) return json({ error: 'unauthorized' }, 401);
      try {
        return json(await deps.backups());
      } catch (err) {
        // 502 so the caller never reads a failed read as an empty report.
        return json({ error: `backups not read: ${(err as Error).message.slice(0, 160)}` }, 502);
      }
    }

    if (url.pathname === '/v1/staging' && deps.stagingState) {
      if (req.method !== 'GET') return json({ error: 'use GET' }, 405);
      if (!authorized(req)) return json({ error: 'unauthorized' }, 401);
      // Null before the first poll: say so instead of answering with a state nobody read.
      return json(deps.stagingState() ?? { state: 'unknown', checkedAt: new Date().toISOString(), detail: 'the staging clock has not read Proxmox yet' });
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      const result = await runChecks(deps.checks);
      return json({ status: result.ok ? 'ok' : 'degraded', ...result }, result.ok ? 200 : 503);
    }

    // Counts only: no question text, no tool output. Bound to 127.0.0.1 with the rest of the server.
    if (req.method === 'GET' && url.pathname === '/metrics' && deps.metrics) {
      return new Response(await deps.metrics.register.metrics(), { headers: { 'content-type': deps.metrics.register.contentType } });
    }

    if (url.pathname === '/v1/media/act' && (deps.actBazarr || deps.actDownload || deps.actReplace || deps.actGrabRelease || deps.actBlocklist || deps.actPlexRefresh || deps.actSeerrSync)) {
      if (req.method !== 'POST') return json({ error: 'use POST' }, 405);
      if (!authorized(req)) return json({ error: 'unauthorized' }, 401);
      let body: z.infer<typeof ActBody>;
      try {
        const parsed = ActBody.safeParse(await req.json());
        if (!parsed.success) return json({ error: 'body must be {"kind": "series" or "movie", "id": <whole number>} or {"action": "download", "title": "...", "season": <optional>} or {"action": "blocklist", "title": "...", "queueIds": [<n>]} or {"action": "grab_release", "title": "...", "guid": "...", "indexerId": <n>} or {"action": "plex_refresh", "section": "Movies" or "TV Shows"} or {"action": "seerr_sync"} or {"action": "replace", "title": "...", "fileId": <n>, "grabId": <n>}' }, 400);
        body = parsed.data;
      } catch {
        return json({ error: 'body is not JSON' }, 400);
      }
      try {
        let message: string;
        if ('action' in body && body.action === 'blocklist') {
          if (!deps.actBlocklist) return json({ error: 'download blocklisting is not configured' }, 404);
          message = await deps.actBlocklist(body.title, body.queueIds);
          log('media act done', { action: 'blocklist', titleLength: body.title.length, items: body.queueIds.length });
        } else if ('action' in body && body.action === 'grab_release') {
          if (!deps.actGrabRelease) return json({ error: 'release grabbing is not configured' }, 404);
          message = await deps.actGrabRelease(body.title, body.guid, body.indexerId);
          log('media act done', { action: 'grab_release', titleLength: body.title.length });
        } else if ('action' in body && body.action === 'plex_refresh') {
          if (!deps.actPlexRefresh) return json({ error: 'Plex refresh is not configured' }, 404);
          message = await deps.actPlexRefresh(body.section);
          log('media act done', { action: 'plex_refresh', section: body.section });
        } else if ('action' in body && body.action === 'seerr_sync') {
          if (!deps.actSeerrSync) return json({ error: 'seerr sync is not configured' }, 404);
          message = await deps.actSeerrSync();
          log('media act done', { action: 'seerr_sync' });
        } else if ('action' in body && body.action === 'replace') {
          if (!deps.actReplace) return json({ error: 'movie replacement is not configured' }, 404);
          message = await deps.actReplace(body.title, body.fileId, body.grabId, body.year);
          log('media act done', { action: 'replace', titleLength: body.title.length });
        } else if ('action' in body) {
          if (!deps.actDownload) return json({ error: 'downloads are not configured' }, 404);
          message = await deps.actDownload(body.title, body.season, body.kind);
          log('media act done', { action: 'download', titleLength: body.title.length, season: body.season });
        } else {
          if (!deps.actBazarr) return json({ error: 'subtitle search is not configured' }, 404);
          message = await deps.actBazarr(body.kind, body.id);
          log('media act done', { kind: body.kind, id: body.id });
        }
        return json({ ok: true, message });
      } catch (err) {
        // A LabToolError message is written for the caller and holds no key.
        const message = err instanceof LabToolError ? err.message : `internal error (${(err as Error)?.name ?? 'unknown'})`;
        log('media act failed', { action: 'action' in body ? body.action : 'subtitles', error: message });
        return json({ ok: false, error: message }, 502);
      }
    }

    if (url.pathname === '/v1/skill/alert') {
      if (deps.skillAlert !== 'on') return json({ error: 'the alert skill is off' }, 404);
      if (req.method !== 'POST') return json({ error: 'use POST' }, 405);
      if (!authorized(req)) return json({ error: 'unauthorized' }, 401);
      let input: z.infer<typeof AlertBody>;
      try {
        const parsed = AlertBody.safeParse(await req.json());
        if (!parsed.success) return json({ error: 'body must be {"monitor": "<1 to 200 characters>", "detail": "<at most 2000>"}' }, 400);
        input = parsed.data;
      } catch {
        return json({ error: 'body is not JSON' }, 400);
      }
      // Its own slot, apart from the ask slot: a question in progress must not cost an alert its hint, and the gateway orders the model calls.
      if (skillBusy) return json({ error: 'an alert is already being explained' }, 429);
      skillBusy = true;
      const started = Date.now();
      try {
        const signal = AbortSignal.any([req.signal, AbortSignal.timeout(deps.skillDeadlineMs ?? ALERT_SKILL_DEADLINE_MS)]);
        const r = await runSkill(alertSkill, input, deps.tools, deps.callModel, deps.model, signal, ({ state, ...rest }) => log('skill state', { state, ...rest }));
        // Lengths and names only: the monitor name and the model's words stay out of the journal.
        log('skill alert answered', { ms: Date.now() - started, by: r.by, act: r.output?.act ?? null, tools: r.toolCalls, toolErrors: r.toolErrors, modelCalls: r.modelCalls, notes: r.notes, monitorLength: input.monitor.length, requestId: currentRequestId() });
        return json({ result: r.output, by: r.by, evidence: r.evidence, examined: r.toolCalls.length, notes: r.notes, ...(r.offer !== undefined ? { offer: r.offer } : {}) });
      } catch (err) {
        const message = err instanceof ModelError ? err.message : `internal error (${(err as Error)?.name ?? 'unknown'})`;
        log('skill alert failed', { ms: Date.now() - started, error: message });
        return json({ error: message }, 502);
      } finally {
        skillBusy = false;
      }
    }

    if (url.pathname === '/v1/skill/scene') {
      if (deps.skillScene !== 'on' || !deps.sceneTools) return json({ error: 'the scene skill is off' }, 404);
      if (req.method !== 'POST') return json({ error: 'use POST' }, 405);
      if (!authorized(req)) return json({ error: 'unauthorized' }, 401);
      let input: z.infer<typeof SceneBody>;
      try {
        const parsed = SceneBody.safeParse(await req.json());
        // No detail from the parser: it would echo the caller's text.
        if (!parsed.success) return json({ error: 'body must be {"spec": <a public scene spec with nodes and no events>, "sinceDays": <1 to 7, default 3>, "render": <default false>}' }, 400);
        input = parsed.data;
      } catch {
        return json({ error: 'body is not JSON' }, 400);
      }
      // Both are known before any read, so a render that cannot be queued costs no model call.
      if (input.render && !deps.renderQueue) return json({ error: 'the render queue is off' }, 409);
      if (input.render && deps.renderQueue!.full) return json({ error: 'the render queue is full' }, 429);
      if (sceneBusy) return json({ error: 'a scene is already being built' }, 429);
      sceneBusy = true;
      const started = Date.now();
      try {
        const signal = AbortSignal.any([req.signal, AbortSignal.timeout(SCENE_SKILL_DEADLINE_MS)]);
        const r = await runSkill(sceneSkill, input, deps.sceneTools, deps.callModel, deps.model, signal, ({ state, ...rest }) => log('skill state', { state, ...rest }));
        const scene = assembleScene(input, r.reads, r);
        const fields = { ms: Date.now() - started, by: r.by, tools: r.toolCalls, toolErrors: r.toolErrors, modelCalls: r.modelCalls, notes: r.notes, requestId: currentRequestId() };
        if (!scene) {
          log('skill scene failed', { level: 'error', ...fields });
          return json({ error: 'the change feed was not read, so no scene was built', evidence: r.evidence }, 502);
        }
        // Null when the queue filled during the read. The spec still comes back.
        const job = input.render ? deps.renderQueue!.add(scene.spec) : undefined;
        log('skill scene answered', { ...fields, job, events: scene.spec.events.length, placed: scene.placed, read: scene.read, skipped: scene.skipped, cut: scene.cut });
        return json({ spec: scene.spec, ...(job !== undefined ? { job } : {}), by: r.by, placed: scene.placed, read: scene.read, skipped: scene.skipped, cut: scene.cut, evidence: r.evidence, examined: r.toolCalls.length, notes: r.notes });
      } catch (err) {
        const message = err instanceof ModelError ? err.message : `internal error (${(err as Error)?.name ?? 'unknown'})`;
        log('skill scene failed', { level: 'error', ms: Date.now() - started, error: message });
        return json({ error: message }, 502);
      } finally {
        sceneBusy = false;
      }
    }

    const isMedia = url.pathname === '/v1/media/ask' && Boolean(deps.mediaTools);
    if (url.pathname === '/v1/ask' || isMedia) {
      if (req.method !== 'POST') return json({ error: 'use POST' }, 405);
      if (!authorized(req)) return json({ error: 'unauthorized' }, 401);

      let body: { question: string; history: Array<{ role: 'user' | 'assistant'; content: string }> };
      try {
        const raw: unknown = await req.json();
        if (isMedia) {
          const parsed = MediaBody.safeParse(raw);
          if (!parsed.success) return json({ error: 'body must be {"question": "<2 to 1500 characters>", "history": [{role, content}] (at most 12)}' }, 400);
          body = parsed.data;
        } else {
          const parsed = AskBody.safeParse(raw);
          if (!parsed.success) return json({ error: 'body must be {"question": "<3 to 500 characters>"}' }, 400);
          body = { question: parsed.data.question, history: [] };
        }
      } catch {
        return json({ error: 'body is not JSON' }, 400);
      }

      if (busy) return json({ error: 'a question is already running' }, 429);
      // A shadow plan from the last question must not hold the one GPU lane against this one.
      shadowAbort?.abort();
      busy = true;
      const started = Date.now();
      try {
        const signal = AbortSignal.any([req.signal, AbortSignal.timeout(deps.deadlineMs ?? ASK_DEADLINE_MS)]);
        // The machine's model gets no tools and plans read tools only. Code alone calls request_action, for the search card
        // on a missing title (PET-1069), so the map keeps it. It only builds a card, and a tap runs it.
        // A guest named by number, an alert ID or a break-in question is read by code first (src/lab/labQuestion.ts).
        // /lab keeps its own loop for a plain question: it has the guest tools and no alert text.
        const found = labSubject(body.question, body.history);
        const subject = found && (isMedia || found.security) ? found : null;
        const reads = subject
          ? await readSubject(subject, { getGuest: deps.tools.get('get_guest'), getAlert: deps.alertTools?.getAlert, listPosts: deps.alertTools?.listPosts }, undefined, CONFIG_WORDS.test(body.question))
          : undefined;
        // A DM that is not about media is answered from the notes (Cue) or by the /lab loop (src/lab/cue.ts).
        const route: Route = isMedia && !subject && deps.noteSearch ? await routeQuestion(body.question, body.history, deps.callModel, deps.model, signal) : 'media';
        if (route !== 'media') log('dm routed', { route, requestId: currentRequestId() });
        const machineTools = isMedia && deps.machine === 'on' && !subject && route === 'media' ? deps.mediaTools : undefined;
        let machineRun: Awaited<ReturnType<typeof runMachine>> | undefined;
        if (machineTools) {
          machineRun = await runMachine(body.question, machineTools, deps.callModel, deps.model, signal, {
            history: body.history,
            propose: deps.machinePropose === 'on',
            onState: ({ state, ...rest }) => log('machine state', { state, ...rest }),
          });
          if (machineRun.kind === 'handoff') log('machine handoff', { reason: machineRun.reason, intent: machineRun.intent, requestId: currentRequestId() });
        }
        // A guest or alert question is answered by code alone: no model, and so no verdict and no proposal.
        const result: AskResult & { machine?: unknown; remember?: string } =
          subject
            ? { answer: subjectAnswer(subject, reads!), remember: REMEMBERED, turns: 0, toolCalls: reads!.toolCalls, toolErrors: reads!.toolErrors, proposals: [], incomplete: false, usage: NO_USAGE }
            : route === 'notes'
              ? { ...(await answerFromNotes(body.question, deps.noteSearch!, deps.callModel, deps.model, signal, body.history.filter((t) => t.role === 'user').at(-1)?.content)), turns: 1, toolErrors: [], usage: NO_USAGE }
              : route === 'lab'
                ? await labAnswer(body.question, body.history, deps, signal)
                : machineRun?.kind === 'done'
              ? machineRun.result
              : isMedia
                ? await ask(body.question, deps.mediaTools!, deps.callModel, deps.model, signal, { system: MEDIA_SYSTEM_PROMPT, history: body.history })
                : await ask(body.question, deps.tools, deps.callModel, deps.model, signal);
        if (isMedia && deps.machine === 'shadow' && !subject && route === 'media') {
          // One plan call beside the answer, logged and discarded. It runs no tool and never delays the reply.
          const planTools = [...deps.mediaTools!.keys()].filter((n) => n !== PROPOSE_TOOL);
          const used = result.toolCalls.map((t) => t.name);
          const requestId = currentRequestId();
          shadowAbort = new AbortController();
          const shadowStart = Date.now();
          void planOnly(body.question, planTools, deps.callModel, deps.model, AbortSignal.any([shadowAbort.signal, AbortSignal.timeout(30_000)]), body.history)
            .then((p) =>
              log('machine shadow', {
                requestId,
                ms: Date.now() - shadowStart,
                titleInQuestion: p?.title ? body.question.toLowerCase().includes(p.title.toLowerCase()) : null,
                intent: p?.intent ?? null,
                planned: p?.tools ?? [],
                used,
                notes: p?.notes ?? [],
                // The doctor is required for a "missing" plan. This is the miss the machine exists to stop.
                doctorSkippedByLoop: p?.intent === 'missing' && !used.includes('ask_doctor'),
                unparsed: p === null,
              }),
            )
            .catch((err: unknown) => log('machine shadow failed', { requestId, error: (err as Error)?.name ?? 'unknown' }));
        }
        const derived = isMedia && route === 'media' && deps.metrics ? deps.metrics.recordAsk(result, [...deps.mediaTools!.keys()]) : undefined;
        log(isMedia ? 'media ask answered' : 'ask answered', { ms: Date.now() - started, turns: result.turns, tools: result.toolCalls, toolErrors: result.toolErrors, usage: result.usage, incomplete: result.incomplete, ...(derived && { toolsOffered: deps.mediaTools!.size, retries: derived.retries, noTool: derived.noTool }), ...('machine' in result && { notes: (result as { machine?: { notes?: string[] } }).machine?.notes }) });
        return json(result);
      } catch (err) {
        const message = err instanceof ModelError ? err.message : `internal error (${(err as Error)?.name ?? 'unknown'})`;
        if (isMedia) deps.metrics?.recordFailure(deps.mediaTools!.size);
        log(isMedia ? 'media ask failed' : 'ask failed', { ms: Date.now() - started, error: message });
        return json({ error: message }, 502);
      } finally {
        busy = false;
      }
    }

    return json({ error: 'not found' }, 404);
  };

  // Keep an inbound X-Request-ID, or make one, so every log line for this request carries it.
  return (req) => withRequestId(acceptRequestId(req.headers.get('x-request-id')), () => handle(req));
}

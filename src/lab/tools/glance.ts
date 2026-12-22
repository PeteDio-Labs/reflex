/**
 * get_glance: the answers Pedro asks for most, in one small read, for a phone widget.
 *
 * It folds six sources and names the worst thing first:
 *   - `lab`      get_overview's monitors, guests, units and desk.
 *   - `needsMe`  the lab-write taps and the PRs routed to Pedro, from Reflex's /v1/tracker
 *                (petedio-pm's tracker file, written every ten minutes).
 *   - `merged`   the PRs merged today, from the same tracker file.
 *   - `threads`  the thread notes in the vault: how many are open, how many closed today.
 *   - `staging`  the staging box's state from this process's Proxmox poll.
 *   - `jobs`     how many items the job board gained today. A count only: no title leaves Plane.
 *                Pedro opened the board to this count on 2026-12-16; get_plane_item still refuses it.
 *
 * The MCP serves it. The /lab model loop does not: it is a fixed summary, not a read to reason over.
 *
 * ⚠ EACH SECTION SAYS WHETHER IT WAS READ. A source that fails is `{ ok: false, error }` and
 * the headline never says "All clear" unless every section was read. When every section
 * fails, the call throws. A tracker file older than TRACKER_STALE_MS, or one the tracker
 * marked unread, is reported as such and cannot produce "nothing waits on you".
 *
 * COST. Lists are cut to a few rows and titles to 80 characters, so one call is about 2 KB.
 */
import { z } from 'zod';
import type { HippocampusConfig } from './hippocampus.js';
import { latestPerReviewer, readReviews } from './reviews.js';
import type { StagingState } from '../stagingClock.js';
import type { GitClone } from './git.js';
import type { PlaneClient } from './plane.js';
import { fetchWithTimeout, LabToolError, type LabTool, type ToolOutput } from './types.js';

export const TRACKER_STALE_MS = 45 * 60_000;
const MAX_ROWS = 3;
const TITLE_MAX = 80;
const THREADS_DIR = 'Claude/threads';
/** "Today" is Pedro's day. */
const DAY_ZONE = 'America/New_York';
/** One Plane read of the job board serves this long, so a widget's refreshes stay far under Plane's rate limit. */
const JOBS_CACHE_MS = 10 * 60_000;
const JOBS_FAIL_CACHE_MS = 60_000;

export interface GlanceConfig {
  /** get_overview, from the lab tool map. */
  overview: LabTool;
  /** Guests whose stop is their normal state, such as the staging box. */
  ignoreVmids: readonly number[];
  /** Reflex's /v1/tracker, with the ask bearer. Null when no ask token is set. */
  tracker: { url: string; token: string; timeoutMs?: number; fetch?: typeof fetch } | null;
  vault: GitClone;
  /** The staging clock's last state, or null before its first poll. */
  staging: () => StagingState | null;
  /** The job board: a Plane client that may read that one project, and its identifier. Null when Plane is not set. */
  jobs: { plane: Pick<PlaneClient, 'createdTimes'>; identifier: string } | null;
  /** The review ledger (the Hippocampus journal). Omitted where Hippocampus is not set: the section is then absent, not failed. */
  reviews?: HippocampusConfig | null;
  now?: () => number;
}

type Failed = { ok: false; error: string };
type Section<T> = ({ ok: true } & T) | Failed;

export interface Headline {
  /** `bad` something is down, `act` something waits on Pedro, `ok` all clear, `unknown` a source was not read. */
  tone: 'bad' | 'act' | 'ok' | 'unknown';
  text: string;
  url: string | null;
}

const cut = (s: string, n = TITLE_MAX) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const reason = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 200);

async function guard<T>(run: () => Promise<{ ok: true } & T>): Promise<Section<T>> {
  try {
    return await run();
  } catch (err) {
    return { ok: false, error: reason(err) };
  }
}

/** The calendar date in DAY_ZONE, as YYYY-MM-DD. */
export function dayOf(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: DAY_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

function ageText(fromIso: string | null, nowMs: number): string | null {
  const t = fromIso ? Date.parse(fromIso) : NaN;
  if (Number.isNaN(t)) return null;
  const min = Math.max(0, Math.floor((nowMs - t) / 60_000));
  return min >= 1440 ? `${Math.floor(min / 1440)}d` : min >= 60 ? `${Math.floor(min / 60)}h` : `${min}m`;
}

interface OverviewSections {
  monitors: { ok: boolean; read?: number; notUp?: Array<{ name: string; status: string }>; error?: string };
  guests: { ok: boolean; read?: number; notRunning?: Array<{ vmid: number; name: string; status: string }>; error?: string };
  desk: { ok: boolean; stalled?: boolean; lastPollError?: string | null; error?: string };
  services: { ok: boolean; read?: number; notActive?: Array<{ unit: string; active: string; sub: string }>; error?: string };
}

async function readLab(cfg: GlanceConfig) {
  const out: ToolOutput = await cfg.overview.run({});
  const s = (out.data as { sections?: OverviewSections }).sections;
  if (!s?.monitors || !s.guests || !s.desk || !s.services) throw new LabToolError('get_overview returned no sections');
  const down: string[] = [];
  const unread: string[] = [];
  for (const [name, sec] of Object.entries(s)) if (!sec.ok) unread.push(name);
  for (const m of s.monitors.notUp ?? []) down.push(`${m.name} is ${m.status}`);
  for (const g of s.guests.notRunning ?? []) if (!cfg.ignoreVmids.includes(g.vmid)) down.push(`${g.name} (${g.vmid}) is ${g.status}`);
  for (const u of s.services.notActive ?? []) down.push(`${u.unit} is ${u.active}`);
  if (s.desk.ok && s.desk.stalled) down.push('merge desk has not polled in an hour');
  if (s.desk.ok && s.desk.lastPollError) down.push('merge desk poll failed');
  return {
    ok: true as const,
    downCount: down.length,
    down: down.slice(0, MAX_ROWS).map((d) => cut(d)),
    read: { monitors: s.monitors.read ?? null, guests: s.guests.read ?? null, units: s.services.read ?? null },
    /** The overview sections that could not be read. With any here, `downCount: 0` is not "all up". */
    unread,
  };
}

const TrackerBody = z.object({
  updated: z.string(),
  unread: z.boolean(),
  coverage: z.string(),
  taps: z.array(z.object({ repo: z.string(), name: z.string(), url: z.string(), since: z.string().nullable() })),
  tapCount: z.number(),
  pedro: z.array(z.object({ repo: z.string(), number: z.number(), title: z.string(), url: z.string(), why: z.string(), updated: z.string() })),
  pedroCount: z.number(),
  openByOwner: z.record(z.string(), z.number()),
  mergedToday: z.object({ date: z.string(), zone: z.string(), count: z.number(), reposRead: z.number(), reposTotal: z.number(), complete: z.boolean() }).nullable(),
});
type TrackerBody = z.infer<typeof TrackerBody>;

async function readTracker(cfg: GlanceConfig): Promise<TrackerBody> {
  const t = cfg.tracker;
  if (!t) throw new LabToolError('LAB_ASK_TOKEN is not set, so Pulse cannot ask Reflex for the tracker');
  const res = await fetchWithTimeout(t.fetch ?? fetch, t.url, { method: 'GET', headers: { authorization: `Bearer ${t.token}` }, redirect: 'error' }, t.timeoutMs ?? 10_000, 'Reflex tracker');
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new LabToolError(`Reflex tracker answered HTTP ${res.status} with a body that is not JSON`);
  }
  if (!res.ok) {
    const b = body as { error?: unknown; detail?: unknown };
    throw new LabToolError(`Reflex tracker answered HTTP ${res.status}: ${String(b?.detail ?? b?.error ?? '').slice(0, 160)}`);
  }
  const parsed = TrackerBody.safeParse(body);
  if (!parsed.success) throw new LabToolError(`Reflex tracker answered a body that is not the tracker's shape (${parsed.error.issues[0]?.path.join('.') ?? '?'})`);
  return parsed.data;
}

async function readThreads(cfg: GlanceConfig, today: string) {
  await cfg.vault.refresh();
  const state = await cfg.vault.state();
  const lines = await cfg.vault.grep('^(status|closed): |^# ', THREADS_DIR);
  const notes = new Map<string, { status?: string; closed?: string; title?: string }>();
  for (const line of lines) {
    const n = notes.get(line.path) ?? {};
    // The first match of each kind is the frontmatter field and the note's own heading.
    if (line.text.startsWith('status: ')) n.status ??= line.text.slice(8).trim();
    else if (line.text.startsWith('closed: ')) n.closed ??= line.text.slice(8).trim();
    else if (line.text.startsWith('# ')) n.title ??= line.text.slice(2).trim();
    notes.set(line.path, n);
  }
  const all = [...notes.values()].filter((n) => n.status);
  if (all.length === 0) throw new LabToolError(`no thread note with a status under ${THREADS_DIR} in the vault clone`);
  const doneToday = all.filter((n) => n.status === 'done' && n.closed === today);
  return {
    ok: true as const,
    read: all.length,
    open: all.filter((n) => n.status === 'open').length,
    doneToday: doneToday.length,
    lastDone: doneToday.slice(-MAX_ROWS).reverse().map((n) => cut(n.title ?? 'untitled')),
    stale: Boolean(state.fetchError),
    commit: state.sha.slice(0, 7),
  };
}

function stagingSection(cfg: GlanceConfig) {
  const s = cfg.staging();
  if (!s) throw new LabToolError('the staging clock has not read Proxmox yet');
  if (s.state === 'unknown') throw new LabToolError(s.detail);
  return s.state === 'up'
    ? { ok: true as const, state: s.state, upHours: Math.floor(s.uptimeSec / 3600), checkedAt: s.checkedAt }
    : { ok: true as const, state: s.state, upHours: null, checkedAt: s.checkedAt };
}

/** The review ledger's day: reviews recorded today by state, and the ones that did not finish. */
async function readReviewsToday(h: HippocampusConfig, today: string, at: number) {
  const r = await readReviews({ ...h, now: () => at }, new Date(at - 2 * 86_400_000).toISOString());
  // One record per PR and reviewer, the newest, so a requested then done sequence counts once and as done.
  const day = latestPerReviewer(r.reviews).filter((x) => !Number.isNaN(Date.parse(x.at)) && dayOf(Date.parse(x.at)) === today);
  const count = (s: string) => day.filter((x) => x.state === s).length;
  const latest = [...day].sort((a, b) => (a.at < b.at ? 1 : -1))[0];
  return {
    ok: true as const,
    today: day.length,
    done: count('done'),
    waiting: count('requested') + count('queued'),
    failed: count('failed'),
    rateLimited: count('rate_limited'),
    last: latest ? cut(`${latest.repo}#${latest.pr} ${latest.reviewer}: ${latest.verdict ?? latest.state}`) : null,
    read: r.read,
    unparsed: r.unparsed,
    /** True when the journal read hit its limit: a count of zero is then not "no reviews today". */
    incomplete: r.truncated,
  };
}

export function glanceTool(cfg: GlanceConfig): LabTool {
  const input = z.object({});
  const now = cfg.now ?? Date.now;
  // One promise per window, set before the await, so calls that arrive together share one Plane read.
  // A failed read is kept for a minute, so a Plane that is down is not asked again on every call.
  let jobsCache: { at: number; ttl: number; times: Promise<string[]> } | null = null;
  async function readJobs(at: number, today: string) {
    const jobs = cfg.jobs;
    if (!jobs) throw new LabToolError('LAB_PLANE_TOKEN is not set, so Pulse cannot count the job board');
    if (!jobsCache || at - jobsCache.at > jobsCache.ttl) {
      const entry = { at, ttl: JOBS_CACHE_MS, times: jobs.plane.createdTimes(jobs.identifier) };
      entry.times.catch(() => {
        entry.ttl = JOBS_FAIL_CACHE_MS;
      });
      jobsCache = entry;
    }
    const times = await jobsCache.times;
    return { ok: true as const, addedToday: times.filter((t) => dayOf(Date.parse(t)) === today).length, read: times.length, project: jobs.identifier };
  }
  return {
    name: 'get_glance',
    description:
      'One small answer to the questions Pedro asks most, for a phone widget: a headline naming the worst thing first, what is down in the lab, ' +
      'the lab-write taps and PRs that wait on him, the PRs merged today, how many threads are open or closed today, the staging box, and how many items the job board gained today. ' +
      'Each section says whether it was read. Takes no input. For detail on the lab, use get_overview.',
    input,
    async run() {
      const at = now();
      const today = dayOf(at);
      const tracker = await guard(async () => ({ ok: true as const, body: await readTracker(cfg) }));
      const [lab, threads, staging, jobs] = await Promise.all([
        guard(() => readLab(cfg)),
        guard(() => readThreads(cfg, today)),
        guard(async () => stagingSection(cfg)),
        guard(() => readJobs(at, today)),
      ]);

      const needsMe = await guard(async () => {
        if (!tracker.ok) throw new LabToolError(tracker.error);
        const t = tracker.body;
        const ageMs = at - Date.parse(t.updated);
        const stale = Number.isNaN(ageMs) || ageMs > TRACKER_STALE_MS;
        return {
          ok: true as const,
          tapCount: t.tapCount,
          taps: t.taps.slice(0, MAX_ROWS).map((x) => ({ text: cut(`${x.repo}: ${x.name}`), waiting: ageText(x.since, at), url: x.url })),
          prCount: t.pedroCount,
          prs: t.pedro.slice(0, MAX_ROWS).map((p) => ({ text: cut(`${p.repo}#${p.number} ${p.title}`), why: cut(p.why), url: p.url })),
          openPrs: Object.values(t.openByOwner).reduce((a, b) => a + b, 0),
          updated: t.updated,
          /** True when the tracker marked its list incomplete, or the file is older than 45 minutes. A zero is then not "none waiting". */
          incomplete: t.unread || stale,
          coverage: t.coverage,
        };
      });

      const merged = await guard(async () => {
        if (!tracker.ok) throw new LabToolError(tracker.error);
        const m = tracker.body.mergedToday;
        if (!m) throw new LabToolError('the tracker file carries no merged count');
        if (m.date !== today) throw new LabToolError(`the tracker's merged count is for ${m.date}, not ${today}`);
        return { ok: true as const, count: m.count, date: m.date, complete: m.complete, reposRead: m.reposRead, reposTotal: m.reposTotal };
      });

      const reviews = cfg.reviews ? await guard(() => readReviewsToday(cfg.reviews!, today, at)) : null;
      const sections = { lab, needsMe, merged, threads, staging, jobs, ...(reviews ? { reviews } : {}) };
      const total = Object.keys(sections).length;
      const failed = Object.entries(sections).filter(([, s]) => !s.ok).map(([k]) => k);
      if (failed.length === Object.keys(sections).length) {
        throw new LabToolError(`every source failed: ${Object.entries(sections).map(([k, s]) => `${k}: ${(s as Failed).error}`).join('; ')}`);
      }

      const labKnown = lab.ok && lab.unread.length === 0;
      const needKnown = needsMe.ok && !needsMe.incomplete;
      let headline: Headline;
      if (lab.ok && lab.downCount > 0) {
        headline = { tone: 'bad', text: lab.downCount === 1 ? lab.down[0]! : `${lab.downCount} things are down: ${lab.down[0]!}`, url: null };
      } else if (needsMe.ok && needsMe.tapCount > 0) {
        const t = needsMe.taps[0]!;
        headline = { tone: 'act', text: `${needsMe.tapCount === 1 ? 'A tap waits' : `${needsMe.tapCount} taps wait`} on you: ${t.text}${t.waiting ? `, ${t.waiting}` : ''}`, url: t.url };
      } else if (needsMe.ok && needsMe.prCount > 0) {
        const p = needsMe.prs[0]!;
        headline = { tone: 'act', text: `${needsMe.prCount === 1 ? 'A PR waits' : `${needsMe.prCount} PRs wait`} on you: ${p.text}`, url: p.url };
      } else if (labKnown && needKnown) {
        headline = { tone: 'ok', text: 'All clear. Nothing is down and nothing waits on you.', url: null };
      } else {
        const what = [!labKnown ? 'the lab' : null, !needKnown ? 'what waits on you' : null].filter(Boolean).join(' and ');
        headline = { tone: 'unknown', text: `Could not read ${what}.`, url: null };
      }

      return {
        source: `${total - failed.length} of ${total} sections read${failed.length ? ` (unread: ${failed.join(', ')})` : ''}; day ${today} ${DAY_ZONE}`,
        data: { asOf: new Date(at).toISOString(), day: today, allSectionsRead: failed.length === 0, headline, sections },
      };
    },
  };
}

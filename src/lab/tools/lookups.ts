/**
 * list_needs and change_progress (CHG-0037): the two status questions that took another thread to answer.
 *
 * Both read a file Reflex serves from petedio-pm (`/v1/needs`, `/v1/changes`), written every ten minutes, and
 * then lay the job tracker's waiting runs (`/v1/jobs`) over it, which is at most a minute old. So an approved
 * tap leaves the answer before the file is rewritten, and a run that started waiting since shows up.
 *
 * ⚠ TAPS NOT READ ARE SAID SO. When /v1/jobs cannot be read, nothing is dropped for a tap, and the result
 * carries why. A file older than STALE_MS is marked stale: the tracker job may be failing.
 */
import { z } from 'zod';
import type { Changes, Needs } from '../../server/routes/lookups.js';
import { fetchWithTimeout, LabToolError, type LabTool } from './types.js';

export const STALE_MS = 45 * 60_000;

export interface LookupsConfig {
  /** Reflex's /v1/tracker URL; the three reads are its siblings. */
  trackerUrl: string;
  /** LAB_ASK_TOKEN. */
  token: string;
  fetch?: typeof fetch;
  now?: () => number;
}

interface Waiting {
  url: string;
  change: string | null;
  pet: string | null;
  title: string;
  event?: string;
}
type Taps = { ok: true; runs: Waiting[] } | { ok: false; why: string };

async function read<T>(cfg: LookupsConfig, path: string): Promise<T> {
  const res = await fetchWithTimeout(cfg.fetch ?? fetch, new URL(path, cfg.trackerUrl).toString(), { method: 'GET', headers: { authorization: `Bearer ${cfg.token}` } }, 8_000, `reflex ${path}`);
  let body: T & { error?: string; detail?: string };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    throw new LabToolError(`reflex ${path} answered HTTP ${res.status} with a body that is not JSON`);
  }
  if (!res.ok) throw new LabToolError(`reflex ${path} answered HTTP ${res.status}: ${body.error ?? ''} ${body.detail ?? ''}`.trim().slice(0, 300));
  return body;
}

async function waitingRuns(cfg: LookupsConfig): Promise<Taps> {
  try {
    const body = await read<{ lastError?: string | null; matched?: number; jobs?: Waiting[] }>(cfg, '/v1/jobs?state=waiting&limit=100');
    if (!Array.isArray(body.jobs)) return { ok: false, why: 'reflex /v1/jobs carries no jobs list' };
    // A failed pass may have missed an approval or a new run, and a cut list cannot prove a run is gone.
    if (body.lastError) return { ok: false, why: `the job tracker's last pass failed: ${body.lastError}`.slice(0, 200) };
    if ((body.matched ?? body.jobs.length) > body.jobs.length) return { ok: false, why: 'more runs wait than one read returns' };
    return { ok: true, runs: body.jobs };
  } catch (err) {
    return { ok: false, why: (err instanceof Error ? err.message : String(err)).slice(0, 200) };
  }
}

const RUN_URL = /\/actions\/runs\/\d+/;
const tapsNote = (t: Taps, updated: string) => (t.ok ? `${t.runs.length} runs waiting at a tap, read live` : `taps not read live, so they are as of ${updated}: ${t.why}`);
const age = (cfg: LookupsConfig, updated: string) => {
  const ms = (cfg.now ?? Date.now)() - Date.parse(updated);
  return { updated, minutes_old: Math.round(ms / 60_000), stale: !(ms < STALE_MS) };
};

export function needsTool(cfg: LookupsConfig): LabTool {
  const input = z.object({
    kind: z.enum(['tap', 'decision', 'host', 'no step written']).optional().describe('Only this kind of step.'),
    pet: z.string().regex(/^PET-\d+$/).optional().describe('Only steps that unblock this PET item.'),
    offset: z.number().int().min(0).default(0).describe('Skip this many items, to read the next page.'),
    limit: z.number().int().min(1).max(30).default(20).describe('The most items to return, in order.'),
  });
  return {
    name: 'list_needs',
    aliases: ['needs_me'],
    description:
      "What waits on Pedro, in order: what he does, its kind (tap, decision, host), its link, the PET items it unblocks and their changes. " +
      "Items shown done by ticket state, a merged pull request or a run are left out and counted under `done`. `check` says what was checked live; " +
      '"not checkable live" means only the ticket states were read. Pull only.',
    input,
    async run({ kind, pet, offset, limit }: z.infer<typeof input>) {
      const [file, taps] = await Promise.all([read<Needs>(cfg, '/v1/needs'), waitingRuns(cfg)]);
      if (!Array.isArray(file.items)) throw new LabToolError('reflex /v1/needs carries no items list');
      let items = file.items.map((i) => ({ ...i, ready_run: undefined as string | undefined }));
      const done = [...file.done];
      if (taps.ok) {
        const waiting = new Set(taps.runs.map((r) => r.url));
        // A line that IS a run (no step written for it) is done once the run no longer waits.
        items = items.filter((i) => {
          const gone = i.step === null && i.kind === 'tap' && i.link && RUN_URL.test(i.link) && !waiting.has(i.link);
          if (gone) done.push({ id: i.link!, why: 'the run no longer waits at a tap' });
          return !gone;
        });
        const listed = new Set(items.map((i) => i.link));
        for (const i of items) {
          if (i.kind !== 'tap' || i.step === null) continue;
          // A push run (a merge, such as a Terraform destroy gate) never stands in for a written step: it shares only
          // the PET item, so its own "Approve the waiting run" line stays.
          i.ready_run = taps.runs.find((r) => r.event !== 'push' && r.pet && i.pets.includes(r.pet))?.url;
          // The written step already points at this run, so it is not listed a second time.
          if (i.ready_run) listed.add(i.ready_run);
        }
        const added = taps.runs
          .filter((r) => !listed.has(r.url))
          .map((r) => ({ order: 0, step: null, what: `Approve the waiting run: ${r.title}`.slice(0, 200), kind: 'tap', pets: r.pet ? [r.pet] : [], changes: r.change?.startsWith('CHG-') ? [r.change] : [], link: r.url, check: 'waiting at its tap, read live', ready_run: undefined }));
        // A run that waits is ready now, so it leads.
        items = [...added, ...items];
      }
      const numbered = items.map((i, n) => ({ ...i, order: n + 1 }));
      const matched = numbered.filter((i) => (!kind || i.kind === kind) && (!pet || i.pets.includes(pet)));
      const page = matched.slice(offset, offset + limit);
      return {
        source: `reflex /v1/needs (petedio-pm tracker/needs.json) and /v1/jobs`,
        data: {
          ...age(cfg, file.updated),
          taps: tapsNote(taps, file.updated),
          total: numbered.length,
          matched: matched.length,
          next_offset: offset + page.length < matched.length ? offset + page.length : null,
          items: page,
          done_count: done.length,
          done: done.slice(0, 10),
          coverage: file.coverage,
        },
      };
    },
  };
}

type Change = Changes['changes'][number];

/** A change's waits with its tap lines replaced by what waits now. */
function liveWaits(c: Change, taps: Taps): string[] {
  if (!taps.ok || c.state === 'closed') return c.waits_on;
  const now = taps.runs.filter((r) => r.change === c.id).map((r) => `tap ${r.url}`);
  const rest = c.waits_on.filter((w) => !w.startsWith('tap '));
  const all = [...now, ...rest];
  return all.length ? all : ['unknown'];
}

export function changeProgressTool(cfg: LookupsConfig): LabTool {
  const input = z.object({
    change: z.string().regex(/^CHG-\d{4,}$/).optional().describe('One change in full, with its tickets and pull requests. Omit for every open change.'),
    include_closed: z.boolean().default(false).describe('Also list closed changes.'),
  });
  return {
    name: 'change_progress',
    aliases: ['change_report'],
    description:
      'How far each change (CHG) is: state, percent done (proven leaf PET items over all of them), epics, tickets left and what it waits on. ' +
      'Name one change to get its tickets and pull requests. Built from petedio-pm every ten minutes, with waiting taps read live. Pull only.',
    input,
    async run({ change, include_closed }: z.infer<typeof input>) {
      const [file, taps] = await Promise.all([read<Changes>(cfg, '/v1/changes'), waitingRuns(cfg)]);
      if (!Array.isArray(file.changes) || !file.changes.length) throw new LabToolError('reflex /v1/changes carries no changes');
      const head = { ...age(cfg, file.updated), taps: tapsNote(taps, file.updated), coverage: file.coverage };
      const source = 'reflex /v1/changes (petedio-pm tracker/changes.json) and /v1/jobs';
      if (change) {
        const c = file.changes.find((x) => x.id === change);
        if (!c) throw new LabToolError(`${change} is not among the ${file.changes.length} changes read`);
        const tickets = c.tickets.slice(0, 50).map((t) => ({ ...t, name: t.name.slice(0, 90) }));
        return { source, data: { ...head, change: { ...c, waits_on: liveWaits(c, taps), tickets, tickets_total: c.tickets.length, prs: c.prs.slice(-40), prs_total: c.prs.length } } };
      }
      const rows = file.changes.filter((c) => include_closed || c.state !== 'closed');
      return {
        source,
        data: {
          ...head,
          shown: rows.length,
          closed_hidden: file.changes.length - rows.length,
          changes: rows.map((c) => {
            const waits = liveWaits(c, taps);
            return {
              id: c.id,
              title: c.title.slice(0, 70),
              state: c.state,
              percent: c.percent,
              done: `${c.done}/${c.total}`,
              epics: c.epics.map((e) => `${e.id} ${e.done}/${e.total}`),
              left: c.left.slice(0, 4),
              left_total: c.left.length,
              waits_on: waits.slice(0, 3),
              waits_total: waits.length,
            };
          }),
        },
      };
    },
  };
}

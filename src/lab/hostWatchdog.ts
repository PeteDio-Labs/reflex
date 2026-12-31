/**
 * The host watchdog (Pedro, 2026-12-21). Every host (bella, otto, 247) writes a one-line heartbeat note to
 * Hippocampus: `<host> <UTC ISO time> tick ok`. This job reads those notes with the `tidy` token and pings Pedro
 * through the hub when a host has been quiet for more than two hours.
 *
 * ⚠ THE TIDY TOKEN READS `lab` NOTES AND CANNOT WRITE THEM. The watchdog keeps its own state in a local JSON file.
 *
 * ⚠ NO HEARTBEAT ON RECORD IS NOT SILENCE. A host that never started is not an outage: a missing note or an
 * unparsable time is counted and logged, and nobody is pinged. A failed read is never quiet: it throws.
 */
import { redact } from 'petedio-mcp-kit';
import { postUrlFrom } from './tools/notifyPedro.js';
import { fetchWithTimeout, LabToolError } from './tools/types.js';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

export const WATCHED_HOSTS = ['bella', 'otto', '247'] as const;
/**
 * Hosts whose silence is recorded for lookup and never pages (Pedro, 2026-12-23: pings only when he must act).
 * Bella's Mac sleeps, and her loop ends when its session closes, so a stale heartbeat there is a fact to look up.
 */
export const LOOKUP_ONLY_HOSTS: ReadonlySet<string> = new Set(['bella']);
export const SILENCE_MS = 2 * 3_600_000;
export const REPEAT_MS = 12 * 3_600_000;
export const WATCHDOG_MAX_PINGS_PER_HOUR = 6;
const SENDER = 'Claude via lab watchdog';

export interface HostRecord {
  alertedForHeartbeat: string;
  alertedAt: string;
  alertId: string;
  snoozed: boolean;
}
export type WatchdogState = Record<string, HostRecord>;
export interface HostReading {
  host: string;
  /** Last heartbeat, or null when there is no heartbeat on record. */
  heartbeat: Date | null;
}
export interface Answer {
  action: string;
  at: string;
}
export interface PingAction {
  type: 'ping';
  host: string;
  minutesSilent: number;
  lastHeartbeat: string;
  repeat: boolean;
}
export interface WatchdogSummary {
  examined: number;
  silent: number;
  pinged: number;
  noHeartbeat: number;
  /** Heartbeats stamped more than five minutes ahead of the clock. They are never trusted and the run fails on them. */
  future: number;
}

export const snoozeId = (host: string): string => `snooze-${host}`;

/** Decide what to do. Pure: no clock, no I/O. A ping's `alertId` stays empty until the runner learns the hub's ID. */
export function evaluateHosts(input: {
  hosts: HostReading[];
  now: Date;
  state: WatchdogState;
  /** Answers by host, for the alert ID stored in that host's record. */
  answers: Record<string, Answer[]>;
}): { actions: PingAction[]; nextState: WatchdogState; summary: WatchdogSummary } {
  const next: WatchdogState = { ...input.state };
  const actions: PingAction[] = [];
  const summary: WatchdogSummary = { examined: input.hosts.length, silent: 0, pinged: 0, noHeartbeat: 0, future: 0 };
  const nowMs = input.now.getTime();

  for (const { host, heartbeat } of input.hosts) {
    if (!heartbeat) {
      summary.noHeartbeat++;
      continue;
    }
    // A stamp more than five minutes ahead of the clock is not a heartbeat: counted, never trusted.
    if (heartbeat.getTime() - nowMs > 300_000) {
      summary.future++;
      continue;
    }
    const hbIso = heartbeat.toISOString();
    let rec = next[host];
    // A heartbeat newer than the one alerted for ends the outage, the snooze included.
    if (rec && heartbeat.getTime() > Date.parse(rec.alertedForHeartbeat)) {
      delete next[host];
      rec = undefined;
    }
    const age = nowMs - heartbeat.getTime();
    if (age <= SILENCE_MS) continue;
    summary.silent++;

    const minutesSilent = Math.floor(age / 60_000);
    if (!rec) {
      next[host] = { alertedForHeartbeat: hbIso, alertedAt: input.now.toISOString(), alertId: '', snoozed: false };
      actions.push({ type: 'ping', host, minutesSilent, lastHeartbeat: hbIso, repeat: false });
      continue;
    }
    if (!rec.snoozed && (input.answers[host] ?? []).some((a) => a.action === snoozeId(host))) {
      rec = next[host] = { ...rec, snoozed: true };
    }
    if (rec.snoozed) continue;
    if (nowMs - Date.parse(rec.alertedAt) >= REPEAT_MS) {
      next[host] = { ...rec, alertedAt: input.now.toISOString(), alertId: '' };
      actions.push({ type: 'ping', host, minutesSilent, lastHeartbeat: hbIso, repeat: true });
    }
  }
  summary.pinged = actions.length;
  return { actions, nextState: next, summary };
}

export interface AnswerSource {
  answers(alertId: string): Promise<Answer[]>;
}

/**
 * The real answer source. It follows the `kind: 'answer'` events the hub records in the alert log (the JSON lines
 * at LAB_ALERT_LOG_PATH, plus the rotated `.1` generation): an event with this alert's `id` carries the pressed button's
 * id in `action` (or, when the hub stores it as text, in `detail`) and its time in `ts`. With no log path it
 * returns no answers, so an unconfigured watchdog never snoozes.
 */
export function alertLogAnswers(path: string): AnswerSource {
  return {
    async answers(alertId) {
      if (!path || !alertId) return [];
      const out: Answer[] = [];
      for (const p of [`${path}.1`, path]) {
        if (!existsSync(p)) continue;
        for (const line of readFileSync(p, 'utf8').split('\n')) {
          if (!line.includes('"answer"')) continue;
          try {
            const e = JSON.parse(line) as { kind?: string; id?: string; action?: string; detail?: string; ts?: string };
            if (e.kind !== 'answer' || e.id !== alertId) continue;
            const action = e.action ?? e.detail;
            if (action) out.push({ action: String(action), at: e.ts ?? '' });
          } catch {
            // A torn line is skipped; the next complete line still counts.
          }
        }
      }
      return out;
    },
  };
}

export function loadState(path: string): WatchdogState {
  if (!existsSync(path)) return {};
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`watchdog state at ${path} is not an object`);
  return parsed as WatchdogState;
}

export function saveState(path: string, state: WatchdogState): void {
  writeFileSync(`${path}.tmp`, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o640 });
  renameSync(`${path}.tmp`, path);
}

const HEARTBEAT = /^\S+\s+(\d{4}-\d{2}-\d{2}T\S+)\s+tick ok$/;

/** Parse the note text. Returns null for text that is not a heartbeat line. */
export function parseHeartbeat(text: string): Date | null {
  const m = HEARTBEAT.exec(text.trim().split('\n')[0]?.trim() ?? '');
  if (!m) return null;
  const t = Date.parse(m[1]!);
  return Number.isNaN(t) ? null : new Date(t);
}

export interface WatchdogConfig {
  baseUrl: string;
  tidyToken: string;
  notifyUrl: string;
  notifyToken: string;
  statePath: string;
}

export interface WatchdogDeps {
  fetch?: typeof fetch;
  now?: () => Date;
  answers: AnswerSource;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
  /** Pings sent by this process, newest last. Pass one array to share the cap across runs. */
  sentLog?: number[];
  /** Hosts whose silence is recorded at severity `log` and never pages. Defaults to LOOKUP_ONLY_HOSTS. */
  lookupOnly?: ReadonlySet<string>;
  loadState?: (path: string) => WatchdogState;
  saveState?: (path: string, state: WatchdogState) => void;
}

export interface WatchdogOutcome extends WatchdogSummary {
  line: string;
}

async function readHeartbeat(cfg: WatchdogConfig, host: string, f: typeof fetch): Promise<Date | null | 'missing'> {
  const res = await fetchWithTimeout(
    f,
    new URL(`/v1/notes/lab/heartbeat-${host}`, cfg.baseUrl).toString(),
    { method: 'GET', headers: { authorization: `Bearer ${cfg.tidyToken}` }, redirect: 'error' },
    15_000,
    'hippocampus',
  );
  if (res.status === 404) return 'missing';
  if (res.status === 401 || res.status === 403) throw new LabToolError(`hippocampus refused the tidy token (HTTP ${res.status})`);
  if (!res.ok) throw new Error(`hippocampus answered HTTP ${res.status} for the ${host} heartbeat read`);
  return parseHeartbeat(await res.text());
}

/**
 * Where the watchdog keeps its state. `LAB_WATCHDOG_STATE` wins. Otherwise the unit's own state directory:
 * systemd sets `STATE_DIRECTORY` for `StateDirectory=lab-agent`, and under `ProtectSystem=strict` it is the one
 * writable path. ⚠ A relative path lands in the working directory, which is read-only there: the save threw EROFS on
 * every run, so no state persisted and a snooze tap was never read (2026-12-31).
 */
export function watchdogStatePath(env: Record<string, string | undefined>): string {
  const set = env.LAB_WATCHDOG_STATE?.trim();
  if (set) return set;
  // systemd joins several state directories with a colon. The first one is the unit's own.
  const dir = env.STATE_DIRECTORY?.split(':')[0]?.trim();
  return dir ? `${dir.replace(/\/+$/, '')}/host-watchdog-state.json` : 'host-watchdog-state.json';
}

export async function runHostWatchdog(cfg: WatchdogConfig, deps: WatchdogDeps): Promise<WatchdogOutcome> {
  const f = deps.fetch ?? fetch;
  const now = (deps.now ?? (() => new Date()))();
  const log = deps.log ?? (() => {});
  const sent = deps.sentLog ?? [];
  const load = deps.loadState ?? loadState;
  const save = deps.saveState ?? saveState;
  const url = postUrlFrom(cfg.notifyUrl);
  const lookupOnly = deps.lookupOnly ?? LOOKUP_ONLY_HOSTS;
  let recorded = 0;

  // Every read first: one failed read throws before anything is decided or sent.
  const hosts: HostReading[] = [];
  for (const host of WATCHED_HOSTS) {
    const r = await readHeartbeat(cfg, host, f);
    if (r === 'missing' || r === null) log('host watchdog: no heartbeat on record', { host, reason: r === 'missing' ? 'no note' : 'unparsable time' });
    hosts.push({ host, heartbeat: r === 'missing' ? null : r });
  }

  const state = load(cfg.statePath);
  const answers: Record<string, Answer[]> = {};
  for (const [host, rec] of Object.entries(state)) answers[host] = rec.alertId ? await deps.answers.answers(rec.alertId) : [];
  const { actions, nextState, summary } = evaluateHosts({ hosts, now, state, answers });

  let failure: Error | null = null;
  let pinged = 0;
  for (const a of actions) {
    const lookup = lookupOnly.has(a.host);
    const t = now.getTime();
    while (!lookup && sent.length && t - sent[0]! > 3_600_000) sent.shift();
    if (!lookup && sent.length >= WATCHDOG_MAX_PINGS_PER_HOUR) {
      failure = new LabToolError(`the watchdog allows ${WATCHDOG_MAX_PINGS_PER_HOUR} pings an hour and that many went out`);
      delete nextState[a.host]; // not sent, so the next run decides again
      if (state[a.host]) nextState[a.host] = state[a.host]!;
      continue;
    }
    const message = redact(
      lookup
        ? `${a.host} has sent no heartbeat for ${a.minutesSilent} minutes (last one ${a.lastHeartbeat}). Its machine may be asleep; this is recorded for lookup and pings no one.`
        : `${a.host} has sent no heartbeat for ${a.minutesSilent} minutes (last one ${a.lastHeartbeat}). A closed laptop is fine: tap "They'll be back" and I stop asking until it reports again.`,
    ).text;
    try {
      if (!lookup) sent.push(t);
      const res = await fetchWithTimeout(
        f,
        url,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${cfg.notifyToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ from: SENDER, message, severity: lookup ? 'log' : 'page', key: `${a.host}-silent`, ...(lookup ? {} : { actions: [{ id: snoozeId(a.host), label: "They'll be back" }] }) }),
        },
        15_000,
        'hub',
      );
      const body = (await res.json().catch(() => ({}))) as { id?: string; outcome?: string };
      if (res.ok && body.id && body.outcome !== (lookup ? 'recorded' : 'posted')) throw new LabToolError(`the hub answered ${body.outcome ?? 'with no outcome'} (${body.id}), so the ${a.host} ${lookup ? 'record' : 'ping'} is not confirmed`);
      if (!res.ok || !body.id) throw new LabToolError(`the hub answered HTTP ${res.status}${body.id ? '' : ' with no reference ID'}, so the ${a.host} ping is not confirmed`);
      nextState[a.host] = { ...nextState[a.host]!, alertId: body.id };
      log('host watchdog: pinged', { host: a.host, id: body.id, outcome: body.outcome, repeat: a.repeat });
      if (lookup) recorded++;
      else pinged++;
    } catch (err) {
      // Not recorded, so the next run tries again.
      if (state[a.host]) nextState[a.host] = state[a.host]!;
      else delete nextState[a.host];
      failure = err as Error;
    }
  }
  save(cfg.statePath, nextState);
  const line = `examined ${summary.examined} hosts, ${summary.silent} silent, ${pinged} pinged, ${summary.noHeartbeat} no-heartbeat, ${summary.future} future-dated${recorded ? `, ${recorded} recorded for lookup` : ''}`;
  if (!failure && summary.future > 0) failure = new Error(`${summary.future} heartbeat(s) are stamped in the future, so those hosts cannot be judged silent; check their clocks`);
  if (failure) throw new Error(`${line}; ${failure.message}`);
  return { ...summary, pinged, line };
}

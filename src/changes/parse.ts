/**
 * Change events from the lab's change feed (petedio-pm `scripts/change_feed.py`, PET-1094).
 *
 * The feed writes one JSON line per event to Loki {job="events", source="change-feed"}. Three kinds:
 * change.opened, change.closed and change.pr_merged. `at` is the event's own time. Loki's timestamp is
 * the push time, so a reader sorts by `at`, never by Loki's order.
 *
 * A line is untrusted text: only known string fields are kept, each cut, so a forged line cannot
 * carry more than a short title into an alert or a tool result.
 */
import { redact } from '../utils/redact.js';

export interface ChangeEvent {
  kind: 'change.opened' | 'change.closed' | 'change.pr_merged';
  eventId: string;
  at: string;
  changeId: string;
  title: string;
  repo?: string;
  pr?: number;
  pets: string[];
  url?: string;
  attributed?: string;
  /** Whose idea the change was: pedro or claude. `none` is a solo PR; absent on events pushed before the field existed. */
  ideaBy?: 'pedro' | 'claude' | 'none' | 'unknown';
}

const KINDS = new Set(['change.opened', 'change.closed', 'change.pr_merged']);
const CHANGE_ID = /^(CHG-\d{4,}|solo|unknown)$/;
const PET = /^PET-\d+$/;
/** An event time later than this far ahead of now is forged or wrong, and a future date would pin it to the top. */
const SKEW_MS = 5 * 60_000;
const AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export const CHANGE_ID_PATTERN = /^CHG-\d{4,}$/;

/**
 * A title is text from a PR, so it is data. Control, bidi and zero-width characters go, and so does
 * the markup Discord renders (links, mentions, code, emphasis), so it cannot become a link or a ping.
 * redact() runs here, on the field, and never on the JSON line, where it could eat a closing quote.
 */
export function cleanTitle(title: string): string {
  const plain = [...title]
    .map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? ' ' : c))
    .join('')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/[[\]()<>@`*~|\\]/g, '');
  return redact(plain).slice(0, 120);
}

/** Parse one feed line. Returns null for a line that is not a well-formed change event. */
export function parseChange(line: string, now: number = Date.now()): ChangeEvent | null {
  let d: Record<string, unknown>;
  try {
    d = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!d || typeof d !== 'object') return null;
  const { kind, event_id: eventId, at, change_id: changeId, title } = d;
  if (typeof kind !== 'string' || !KINDS.has(kind) || typeof eventId !== 'string' || typeof at !== 'string' || !AT.test(at) || Date.parse(at) > now + SKEW_MS) return null;
  if (typeof changeId !== 'string' || !CHANGE_ID.test(changeId)) return null;
  const pets = Array.isArray(d.pets) ? d.pets.filter((p): p is string => typeof p === 'string' && PET.test(p)).slice(0, 12) : [];
  const url = typeof d.url === 'string' && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(d.url) ? d.url : undefined;
  return {
    kind: kind as ChangeEvent['kind'],
    eventId: eventId.slice(0, 120),
    at,
    changeId,
    title: typeof title === 'string' ? cleanTitle(title) : '',
    repo: typeof d.repo === 'string' && /^[\w.-]{1,60}$/.test(d.repo) ? d.repo : undefined,
    pr: typeof d.pr === 'number' && Number.isInteger(d.pr) ? d.pr : undefined,
    pets,
    url,
    attributed: typeof d.attributed === 'string' ? d.attributed.slice(0, 20) : undefined,
    ideaBy: d.idea_by === 'pedro' || d.idea_by === 'claude' || d.idea_by === 'none' || d.idea_by === 'unknown' ? d.idea_by : undefined,
  };
}

/** The newest `n` events by their own time, with the count of lines that were not change events. */
/** `lines` run oldest push first: of two lines with one event_id, the earlier push counts, so a later forged line cannot shadow it. */
export function newestChanges(lines: string[], n: number, keep: (e: ChangeEvent) => boolean = () => true, now: number = Date.now()): { events: ChangeEvent[]; skipped: number } {
  const seen = new Set<string>();
  const events: ChangeEvent[] = [];
  let skipped = 0;
  for (const line of lines) {
    const e = parseChange(line, now);
    if (!e) {
      skipped++;
      continue;
    }
    if (seen.has(e.eventId) || !keep(e)) continue;
    seen.add(e.eventId);
    events.push(e);
  }
  events.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return { events: events.slice(0, n), skipped };
}

/** One short line for an alert or a list: "2h ago: CHG-0003 reflex#231 Check out thalamus". */
export function describeChange(e: ChangeEvent, now: number): string {
  const mins = Math.max(0, Math.round((now - Date.parse(e.at)) / 60_000));
  const ago = mins < 60 ? `${mins}m` : mins < 2880 ? `${Math.round(mins / 60)}h` : `${Math.round(mins / 1440)}d`;
  const what = e.kind === 'change.pr_merged' ? `${e.repo}#${e.pr}` : e.kind === 'change.opened' ? 'opened' : 'closed';
  const idea = e.ideaBy === 'pedro' || e.ideaBy === 'claude' ? ` · idea: ${e.ideaBy}` : '';
  return `${ago} ago · ${e.changeId} ${what}${idea} · ${e.title}`.slice(0, 200);
}

/**
 * When each lab patch window is due (PET-1032). Times are Eastern.
 *
 * ⚠ GITHUB STARTS A SCHEDULE RUN HOURS LATE. It started Monday 2026-12-14's 4:30 AM ET plex run 21
 * hours after its slot, and by then the run saw it was no slot and patched nothing. This module is
 * the on-time start: it says which window is due now, and the runner dispatches lab-window.yml.
 * The workflow still decides from the clock, so a dispatch outside a slot patches nothing.
 */
import { localTime } from '../reports/schedule.js';

export type WindowSlot = 'apps' | 'platform' | 'plex';

interface Slot {
  name: WindowSlot;
  /** Local weekday, 0 = Sunday. */
  weekday: number;
  hour: number;
  minute: number;
}

/** Keep in step with SLOTS in petedio-iac scripts/lab-window.py. */
export const WINDOW_SLOTS: readonly Slot[] = [
  { name: 'apps', weekday: 6, hour: 4, minute: 30 },
  { name: 'platform', weekday: 6, hour: 5, minute: 0 },
  { name: 'plex', weekday: 1, hour: 4, minute: 30 },
];

/**
 * A slot is due from its minute until this many minutes later. The workflow treats a start more than
 * 20 minutes late as late and refuses, so a retry past 10 minutes would only cause an alert.
 */
export const DISPATCH_GRACE_MINUTES = 10;

export interface DueWindow {
  slot: WindowSlot;
  /** Local date, so a slot fires once per day it falls on. */
  key: string;
  minutesLate: number;
}

/** The windows due at `at` that have not fired. `fired` holds keys such as `2026-12-19:apps`. */
export function dueWindows(at: Date, fired: ReadonlySet<string>): DueWindow[] {
  const t = localTime(at);
  const out: DueWindow[] = [];
  for (const s of WINDOW_SLOTS) {
    if (t.weekday !== s.weekday) continue;
    const late = t.minutes - (s.hour * 60 + s.minute);
    if (late < 0 || late > DISPATCH_GRACE_MINUTES) continue;
    const key = `${t.date}:${s.name}`;
    if (!fired.has(key)) out.push({ slot: s.name, key, minutesLate: late });
  }
  return out;
}

/** True once a slot's grace has ended with no dispatch, so the runner says so once. */
export function missedWindows(at: Date, fired: ReadonlySet<string>): DueWindow[] {
  const t = localTime(at);
  const out: DueWindow[] = [];
  for (const s of WINDOW_SLOTS) {
    if (t.weekday !== s.weekday) continue;
    const late = t.minutes - (s.hour * 60 + s.minute);
    if (late <= DISPATCH_GRACE_MINUTES || late > DISPATCH_GRACE_MINUTES + 30) continue;
    const key = `${t.date}:${s.name}`;
    if (!fired.has(key)) out.push({ slot: s.name, key, minutesLate: late });
  }
  return out;
}

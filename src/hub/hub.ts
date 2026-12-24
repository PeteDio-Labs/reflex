/**
 * The Discord hub: one front door for every sender (Pedro, 2026-12-11).
 *
 * A sender names a severity and the hub decides. Only `page` reaches Discord; `digest`, `info`
 * and `log` are recorded and nowhere else, so a sender cannot wake Pedro by marking everything
 * urgent, and a sender the policy does not know is record-only. Every event gets an ID and a
 * record, posted or not, so "why did nothing ping me" has an answer.
 *
 * The poster is a seam. Today it is the bot this process runs; a separate bot for Claude is a
 * different `Poster`, chosen by configuration, and nothing else here changes.
 */
export const SEVERITIES = ['page', 'digest', 'info', 'log'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** What happened to one event. */
export type Outcome = 'posted' | 'repeat' | 'recorded' | 'failed';

/** Whatever actually puts a message in front of Pedro. */
export interface Poster {
  post(text: string, opts?: PostOptions): Promise<{ messageId: string }>;
  /** True when this bot can receive a tap on its own quick-action buttons. Discord sends a press to the app that sent the card. */
  takesActions?(): boolean;
}

/** A tap is a link button under the message: one https URL Pedro opens from his phone. */
export interface Tap {
  label: string;
  url: string;
}
export interface PostOptions {
  taps?: Tap[];
  /** Quick-action buttons. They become buttons with customId `hub:<alertId>:<actionId>`; `alertId` is required with them. */
  actions?: PostAction[];
  alertId?: string;
}

/** One quick-action button on a hub DM. */
export interface PostAction {
  id: string;
  label: string;
}

/** The customId prefix of a hub button, and its parser. The whole customId stays under Discord's 100 characters. */
export const HUB_BUTTON_PREFIX = 'hub';
export const hubCustomId = (alertId: string, actionId: string): string => `${HUB_BUTTON_PREFIX}:${alertId}:${actionId}`;
export function parseHubCustomId(customId: string): { alertId: string; actionId: string } | null {
  const m = /^hub:(AL-[0-9A-HJKMNP-TV-Z]{5}):([a-z0-9-]{1,24})$/.exec(customId);
  return m ? { alertId: m[1]!, actionId: m[2]! } : null;
}

/** A repeat of the same key inside this window is recorded, not posted again. */
export const REPEAT_WINDOW_MS = 6 * 3600_000;

export class RepeatGate {
  private seen = new Map<string, number>();
  constructor(private now: () => number = Date.now) {}

  /** True when this key already posted inside the window. The first caller of a key starts the window. */
  repeats(key: string): boolean {
    const t = this.now();
    for (const [k, at] of this.seen) if (t - at > REPEAT_WINDOW_MS) this.seen.delete(k);
    if (this.seen.has(key)) return true;
    this.seen.set(key, t);
    return false;
  }

  /** A post that failed must not start a window, or the retry would read as a repeat. */
  forget(key: string): void {
    this.seen.delete(key);
  }
}

export function wantsDm(severity: Severity): boolean {
  return severity === 'page';
}

/**
 * Alert IDs and the append-only alert log (observability phase 2).
 *
 * Every alert Reflex posts to Discord carries a short ID, such as AL-7K3F9. Pedro pastes it
 * to Claude, and the lab MCP's get_alert tool finds the record here.
 *
 * THE ID. It is five characters of Crockford base32 (no I, L, O or U) from a hash, so it reads
 * aloud and on a phone. An incident batch's ID derives from its batch id, so every edit of one
 * Discord message shows the same ID. A standalone embed derives from its monitor and time.
 *
 * THE LOG. One JSON line per post or edit, appended, never rewritten. Each line holds the
 * monitor names, the probe's message (cut and redacted), the request ID in scope, and the time.
 * A failed write logs a warning and never blocks the alert: the DM is the job. A line is written
 * after the DM or edit succeeds, so the log holds what Discord showed. Past 8 MiB the log rotates
 * to one older generation.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { config } from '../config.js';
import { currentRequestId, logger } from '../utils/index.js';
import { redact } from '../utils/redact.js';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** AL- plus five Crockford base32 characters from a SHA-256 of the key. */
export function alertShortId(key: string): string {
  const h = createHash('sha256').update(key).digest();
  let out = '';
  for (let i = 0; i < 5; i++) out += ALPHABET[h[i]! & 31];
  return `AL-${out}`;
}

export interface AlertEvent {
  ts: string;
  id: string;
  /** `notify`, `report` and `desk` are the free-text DMs: /v1/notify, the scheduled reports and the merge desk. */
  kind: 'down' | 'up' | 'info' | 'notify' | 'report' | 'desk' | 'hub' | 'answer';
  monitors: string[];
  detail: string;
  requestId?: string;
  /** Hub events only: what the sender asked for, and what the hub did. */
  severity?: string;
  outcome?: string;
  /** Hub events only: the bot that carried the DM, `synapse` or `reflex`. */
  via?: string;
  /** Down events only (PET-1093): whether the DM carried a triage hint, which kind, and how many change lines. Never the text. */
  hint?: boolean;
  hintBy?: 'local' | 'hosted' | 'reads';
  changes?: number;
  /** `answer` events only: the id of the button Pedro tapped. */
  action?: string;
}

export { redact };

export function alertLogPath(): string {
  if (config.alerts.logPath) return config.alerts.logPath;
  return config.alerts.statePath ? join(dirname(config.alerts.statePath), 'alert-events.jsonl') : '';
}

/**
 * An ID for a free-text DM that is not a Kuma alert (notify, reports, the desk). Pedro asked on
 * 2026-12-11 that everything that reaches Discord carry an ID Claude can look up. `line` goes at
 * the end of the message, small, and `record()` runs once Discord took it, so the log holds what
 * was shown. The body is cut and redacted like an alert's probe message.
 */
export function stampPost(kind: 'notify' | 'report' | 'desk', from: string, text: string): { id: string; line: string; record: () => void } {
  const id = standaloneAlertId(from);
  return { id, line: `-# ref ${id}`, record: () => recordAlert(kind, id, [from], text) };
}

/** One generation is kept: past this size the log moves to <path>.1 and a new one starts. */
export const ALERT_LOG_MAX_BYTES = 8 * 1024 * 1024;
const madeDirs = new Set<string>();

/** A fresh ID for a standalone alert, which belongs to no batch. */
export function standaloneAlertId(monitor: string): string {
  return alertShortId(`${monitor}:${Date.now()}:${randomBytes(4).toString('hex')}`);
}

/** Append one event under an ID that alertShortId made. Never throws, and never blocks the alert. */
export function recordAlert(kind: AlertEvent['kind'], id: string, monitors: string[], detail: string, extra: Pick<AlertEvent, 'severity' | 'outcome' | 'via' | 'hint' | 'hintBy' | 'changes' | 'action'> = {}): boolean {
  try {
    const names = monitors.slice(0, 40);
    const rid = currentRequestId();
    const event: AlertEvent = {
      ts: new Date().toISOString(),
      id,
      kind,
      monitors: names,
      detail: redact(String(detail ?? '')).slice(0, 900),
      ...(rid ? { requestId: rid } : {}),
      ...extra,
    };
    // The journal line ships to Loki and carries request_id too, so the ID is searchable there.
    // The probe detail stays out of it.
    logger.info(`[alert] id=${id} kind=${kind} monitors=${names.join(',')}${extra.outcome ? ` outcome=${extra.outcome}` : ''}`);
    const path = alertLogPath();
    if (!path) return false;
    const dir = dirname(path);
    if (!madeDirs.has(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o750 });
      madeDirs.add(dir);
    }
    let size = 0;
    try {
      size = statSync(path).size;
    } catch {
      // No file yet: nothing to rotate.
    }
    if (size > ALERT_LOG_MAX_BYTES) {
      try {
        renameSync(path, `${path}.1`);
      } catch (err) {
        logger.warn(`[alertLog] cannot rotate ${path}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    appendFileSync(path, `${JSON.stringify(event)}\n`, { encoding: 'utf8', mode: 0o640 });
    return true;
  } catch (err) {
    logger.warn(`[alertLog] cannot record ${id}: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** Pedro's recorded button taps, oldest first. Reads the live log and its one rotated generation. Never throws. */
export function readAnswers(alertId?: string): { id: string; action: string; at: string }[] {
  const path = alertLogPath();
  const out: { id: string; action: string; at: string }[] = [];
  if (!path) return out;
  for (const p of [`${path}.1`, path]) {
    try {
      if (!existsSync(p)) continue;
      for (const line of readFileSync(p, 'utf8').split('\n')) {
        if (!line.includes('"answer"')) continue;
        try {
          const e = JSON.parse(line) as Partial<AlertEvent>;
          if (e.kind === 'answer' && typeof e.id === 'string' && typeof e.action === 'string' && typeof e.ts === 'string' && (!alertId || e.id === alertId)) {
            out.push({ id: e.id, action: e.action, at: e.ts });
          }
        } catch {
          // An unreadable line is skipped, as get_alert does.
        }
      }
    } catch (err) {
      logger.warn(`[alertLog] cannot read answers from ${p}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out;
}

/**
 * Replay the alerts Kuma sent while this process was down (PET-1068).
 *
 * Kuma sends one webhook when a monitor changes state and never resends it. pete-bot runs on pve03, so
 * when pve03 reboots, the DOWN webhooks for the services that fell with it arrive at a closed port and
 * are lost. Nobody hears about an outage that is still going.
 *
 * Every `intervalMs`, and once at start, this reads what Kuma shows now and compares it with the alert
 * store:
 *   - a monitor that is down in Kuma and has no open incident or hold gets a synthetic DOWN;
 *   - a monitor that is up in Kuma and sits in an open incident, still down, or in a hold with no UP, gets a
 *     synthetic UP.
 * Both go through the ordinary `/v1/alert` route on this process, so holds, grouping and edit-in-place
 * apply unchanged. The sweep reports what it read, and a failed read throws instead of looking like
 * "nothing to replay".
 *
 * ⚠ Kuma's status page lists only some monitors. The summary says how many it read.
 */
import { readKuma, type KumaConfig, type MonitorState } from '../lab/tools/kuma.js';
import { activeBatches, getHold, isInBatch } from './alertStore.js';
import { logger } from '../utils/index.js';

export interface ReconcileSummary {
  read: number;
  down: number;
  replayedDown: string[];
  replayedUp: string[];
  failed: number;
}

export interface ReconcileDeps {
  read?: (cfg: KumaConfig) => Promise<MonitorState[]>;
  /** Posts one synthetic webhook to this process's own alert route. Throws on a non-2xx answer. */
  post: (body: unknown) => Promise<void>;
}

/** The message of a replayed UP. It arrives when the sweep runs, so it says nothing about how long the outage took. */
export const REPLAYED_UP = 'up (replayed)';

/**
 * A held DOWN that still waits for its UP. A lost UP would send the DOWN at the deadline for a service that is up.
 * A hold that started after the Kuma read is newer than the snapshot, which cannot say it has recovered.
 */
function stillHeld(name: string, readAt: number): boolean {
  const hold = getHold(name);
  return hold !== undefined && hold.upAt === undefined && hold.since < readAt;
}

function stillOpen(name: string): boolean {
  return activeBatches().some((b) => b.monitors[name] && b.monitors[name]!.recoveredAt === undefined);
}

export async function reconcileOnce(cfg: KumaConfig, deps: ReconcileDeps): Promise<ReconcileSummary> {
  const readAt = Date.now();
  const monitors = await (deps.read ?? readKuma)(cfg);
  const summary: ReconcileSummary = { read: monitors.length, down: 0, replayedDown: [], replayedUp: [], failed: 0 };
  const stillDown = new Set(
    activeBatches().flatMap((b) => Object.entries(b.monitors).filter(([, s]) => s.recoveredAt === undefined).map(([n]) => n)),
  );
  for (const m of monitors) {
    const isDown = m.status === 'down';
    if (isDown) summary.down++;
    // The read is a snapshot and each post takes time, so the store is read again right before a post.
    let body: unknown = null;
    if (isDown && !isInBatch(m.name) && !getHold(m.name)) {
      body = { heartbeat: { status: 0, msg: `${m.message || 'down'} (replayed: Kuma shows it down since ${m.since ?? 'unknown'})` }, monitor: { name: m.name } };
      summary.replayedDown.push(m.name);
    } else if (m.status === 'up' && ((stillDown.has(m.name) && stillOpen(m.name)) || stillHeld(m.name, readAt))) {
      body = { heartbeat: { status: 1, msg: REPLAYED_UP }, monitor: { name: m.name } };
      summary.replayedUp.push(m.name);
    }
    if (!body) continue;
    // A real webhook may have landed during the sweep: skip a replay it already made unnecessary.
    if (isDown && (isInBatch(m.name) || getHold(m.name))) {
      summary.replayedDown.pop();
      continue;
    }
    try {
      await deps.post(body);
    } catch (err) {
      summary.failed++;
      logger.warn(`[reconcile] could not replay ${m.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  logger.info(
    `[reconcile] read ${summary.read} monitors, ${summary.down} down; replayed ${summary.replayedDown.length} down and ${summary.replayedUp.length} up, ${summary.failed} failed`,
  );
  return summary;
}

/** Start the sweep. The first run waits for Discord to be ready, so a replay is not lost to a closed client. */
export function startReconcile(
  cfg: KumaConfig,
  opts: { intervalMs: number; ready: () => boolean; post: ReconcileDeps['post'] },
): () => void {
  let inFlight = false;
  let firstDone = false;
  const tick = async () => {
    if (inFlight || !opts.ready()) return;
    inFlight = true;
    try {
      await reconcileOnce(cfg, { post: opts.post });
      firstDone = true;
    } catch (err) {
      logger.error(`[reconcile] cannot read Kuma, nothing was compared: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      inFlight = false;
    }
  };
  // The first sweep is the startup case, so it retries every 15 s until Discord is ready and one sweep has run.
  const first = setInterval(() => {
    if (firstDone) clearInterval(first);
    else void tick();
  }, 15_000);
  const timer = setInterval(() => void tick(), opts.intervalMs);
  first.unref?.();
  timer.unref?.();
  return () => {
    clearInterval(first);
    clearInterval(timer);
  };
}

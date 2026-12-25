/**
 * POST /v1/alert — take an Uptime Kuma webhook and put it in the owner's DM.
 *
 * WHY THIS EXISTS. Kuma watched 19 services and could reach nobody: 0 notification
 * channels, 0 attachments. On 2026-09-09 it logged 1724 consecutive DOWN heartbeats
 * across a nine-and-a-half-hour Vault outage and told no one (PET-374).
 *
 * WHY NOT THE OLD /v1/notify. That route's schema wanted a `pl_` planId and an `mcUrl` from a
 * Mission Control that no longer exists, and it is HMAC-gated. Kuma's generic webhook
 * cannot sign a body, so it could never satisfy either. This route takes Kuma's own
 * shape and authenticates with a bearer token, which is the strongest thing the sender
 * can actually produce. (PET-579 later reused the name for an unrelated free-text route.)
 *
 * WHY IT EDITS. One message per incident, edited in place (PET-384). Kuma's native
 * Discord provider posts DOWN and UP as unrelated messages, and this route used to post
 * a fresh DM per DOWN heartbeat on top of that. Across 19 flapping monitors that is the
 * difference between a channel you read and one you mute — and a muted channel is how
 * the outage above reached nobody. alertStore owns the grouping rules.
 */
import { withRetry } from '../../utils/resilience.js';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { Client, DMChannel, EmbedBuilder as Embed } from 'discord.js';
import { EmbedBuilder } from 'discord.js';
import { config } from '../../config.js';
import { logger } from '../../utils/index.js';
import {
  recordDown,
  recordUp,
  foldOrphanUp,
  attachMessage,
  size,
  isInBatch,
  getHold,
  addHold,
  takeHold,
  discardDown,
  markHoldUp,
  activeHolds,
  activeBatches,
  setNote,
  type AlertBatch,
} from '../alertStore.js';
import { alertDms, alertBatchesOpen, alertDecisions } from '../../metrics/index.js';
import { scheduleDecider, type MaintenanceDecider } from '../decider.js';
import { addSample, deadlineMs, stats } from '../baseline.js';
import { REPLAYED_UP } from '../reconcile.js';
import { alertShortId, recordAlert, standaloneAlertId } from '../alertLog.js';
import { TRIAGE_BUSY, hintBy, triageNote, type Triager } from '../triage.js';
import type { RecentChanges } from '../../changes/recent.js';
import { mediaPending, proposalRow } from '../../media/actions.js';
import { restartCardConfigured } from '../../clients/labAction.js';
import type { Proposal } from '../../lab/tools/propose.js';

/** Discord refuses an embed description over 4096 characters. Leave room for the code block of a single monitor. */
const DESCRIPTION_BUDGET = 3800;
/** Marks a note the model wrote, so the render can drop it first when an incident grows past the budget. */
const HINT_MARK = 'Suggested by the local model';

// Kuma sends more than this; only these are depended on, and unknown keys are
// ignored rather than rejected so a Kuma upgrade cannot break alerting.
const AlertSchema = z.object({
  heartbeat: z
    .object({
      // 0 DOWN, 1 UP, 2 PENDING, 3 MAINTENANCE.
      status: z.number().int().optional(),
      msg: z.string().optional(),
      time: z.string().optional(),
    })
    .optional(),
  monitor: z.object({ name: z.string().min(1).max(200) }).optional(),
  msg: z.string().max(2000).optional(),
});

const COLOR_DOWN = 0xed4245;
const COLOR_UP = 0x57f287;
const COLOR_OTHER = 0xfee75c;

function humanise(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  const hours = Math.floor(seconds / 3600);
  return `${hours}h${Math.round((seconds % 3600) / 60)}m`;
}

/**
 * One embed for the whole incident. A single monitor keeps the shape it always had;
 * several are listed, so a node reboot reads as one event with eight lines rather than
 * eight events.
 */
function renderBatch(batch: AlertBatch, detail: string, now = Date.now(), changes = ''): Embed {
  const entries = Object.entries(batch.monitors).sort(([a], [b]) => a.localeCompare(b));
  const stillDown = entries.filter(([, state]) => state.recoveredAt === undefined);
  const recovered = stillDown.length === 0;
  const single = entries.length === 1;

  const embed = new EmbedBuilder()
    .setColor(recovered ? COLOR_UP : COLOR_DOWN)
    .setTitle(
      single
        ? `${recovered ? '🟢 UP' : '🔴 DOWN'} — ${entries[0]![0]}`
        : recovered
          ? `🟢 ${entries.length} services recovered`
          : `🔴 ${stillDown.length} of ${entries.length} services down`,
    )
    .setTimestamp(new Date(now));

  const line = ([name, state]: (typeof entries)[number], withHints: boolean) => {
    if (state.recoveredAt !== undefined) {
      // PET-436: no DOWN reached this process, so there is no outage length to report.
      if (state.unseenDown) return `🟢 **${name}** — recovered`;
      return `🟢 **${name}** — recovered after ${humanise(Math.max(0, Math.round((state.recoveredAt - state.since) / 1000)))}`;
    }
    const bits: string[] = [];
    const seconds = Math.max(0, Math.round((now - state.since) / 1000));
    if (seconds >= 60) bits.push(`down for ${humanise(seconds)}`);
    if (state.checks > 1) bits.push(`${state.checks} checks`);
    const note = state.note && (withHints || !state.note.includes(HINT_MARK)) ? state.note : '';
    return `🔴 **${name}**${bits.length ? ` — ${bits.join(', ')}` : ''}${note ? `\n${note}` : ''}`;
  };
  // A model hint is the first thing to go when an incident has too many lines for one embed.
  let lines = entries.map((e) => line(e, true));
  if (lines.join('\n').length > DESCRIPTION_BUDGET) lines = entries.map((e) => line(e, false));

  // The probe's own message is worth showing for one monitor and unreadable for eight.
  const body = single && detail ? `${lines.join('\n')}\n\`\`\`${detail.slice(0, 900)}\`\`\`` : lines.join('\n');
  embed.setDescription(body.slice(0, 4000));
  // PET-1093: what changed lately, so the first question in an outage is already answered. Down incidents only.
  if (changes && !recovered) embed.addFields({ name: 'Last 3 changes', value: changes.slice(0, 900) });
  // The ID is the same on every edit of this message.
  embed.setFooter({ text: alertShortId(batch.id) });
  return embed;
}

/**
 * Read what a batch's message shows, now, and return the function that logs it once Discord has taken the message.
 * Call it right after rendering and before any await, so a recovery that lands mid-send cannot change the record.
 * The probe detail is kept only for one monitor, as the embed does.
 */
function snapshotBatch(batch: AlertBatch, detail: string, embed: Embed): () => void {
  const names = Object.keys(batch.monitors);
  const recovered = Object.values(batch.monitors).every((m) => m.recoveredAt !== undefined);
  const id = alertShortId(batch.id);
  if (recovered) return () => recordAlert('up', id, names, names.length === 1 ? detail : '');
  // PET-1093: flags and counts only, read from the embed as rendered, so a hint the budget dropped is not logged as shown.
  const description = embed.data.description ?? '';
  const by = Object.values(batch.monitors)
    .filter((m) => m.recoveredAt === undefined && m.note && description.includes(m.note))
    .map((m) => hintBy(m.note))
    .find((b) => b !== undefined);
  const shown = embed.data.fields?.find((f) => f.name === 'Last 3 changes')?.value ?? '';
  const flags = {
    hint: by !== undefined,
    ...(by ? { hintBy: by } : {}),
    changes: shown ? shown.split('\n').filter(Boolean).length : 0,
  };
  return () => recordAlert('down', id, names, names.length === 1 ? detail : '', flags);
}

/** Footer for an embed that belongs to no batch. The returned function logs it once the DM is out. */
function stampStandalone(embed: Embed, kind: 'down' | 'up' | 'info', monitor: string, detail: string): () => void {
  const id = standaloneAlertId(monitor);
  embed.setFooter({ text: id });
  return () => recordAlert(kind, id, [monitor], detail);
}

async function editInPlace(dm: DMChannel, messageId: string, embed: Embed, components: ReturnType<typeof proposalRow>[] = []): Promise<boolean> {
  try {
    const message = await dm.messages.fetch(messageId);
    // Every edit says which buttons the message keeps. An empty list removes them, so a recovered incident has none.
    await message.edit({ embeds: [embed], components });
    return true;
  } catch (err) {
    // The message was deleted, or Discord refused. Falling back to a fresh send keeps
    // the monitor audible; silently failing the edit would mute it permanently.
    logger.warn(`/v1/alert could not edit ${messageId}, sending a new message: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** When Kuma's heartbeat time parses, the decider reads it; otherwise the receipt time. Kuma runs TZ=UTC. */
function heartbeatTime(raw: string | undefined, receivedAt: number): Date {
  if (!raw) return new Date(receivedAt);
  const parsed = new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`);
  return Number.isNaN(parsed.getTime()) ? new Date(receivedAt) : parsed;
}

function seconds(ms: number): string {
  return `${Math.round(ms / 1000)}s`;
}

/** The first reconcile sweep runs 15 s after start and retries every 15 s until Discord is ready. */
export const RESTORE_GRACE_MS = 45_000;

export function createAlertHandler(
  client: Client,
  decider: MaintenanceDecider = scheduleDecider(config.alerts.maintenanceWindows),
  /** How long to wait before trying a held DOWN's DM again. */
  retryMs = 30_000,
  /** Adds a one-line hint to a DOWN after its DM is out. Null leaves every DM plain. */
  triager: Triager | null = null,
  /** The last changes from the change feed (PET-1093). Null leaves the DM as it was. */
  changes: RecentChanges | null = null,
) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Monitors whose deadline DM is in flight, with a promise that settles when the attempt ends. */
  const announcing = new Map<string, Promise<void>>();

  /**
   * One edit at a time per incident message. Every edit renders the batch inside the queue, so the last edit to land
   * always shows the newest state, and a late hint cannot overwrite a recovery.
   */
  const editQueue = new Map<string, Promise<unknown>>();
  function serial<T>(batchId: string, fn: () => Promise<T>): Promise<T> {
    const run = (editQueue.get(batchId) ?? Promise.resolve()).then(fn, fn);
    const tail = run.then(() => undefined, () => undefined);
    editQueue.set(batchId, tail);
    void tail.then(() => {
      if (editQueue.get(batchId) === tail) editQueue.delete(batchId);
    });
    return run;
  }
  /**
   * The restart card (PET-1069): one Confirm and Cancel row per incident message, kept while a monitor is still down and
   * the pending proposal is alive. The button names a random id, so a forged button cannot name another guest.
   */
  const restartCards = new Map<string, { id: string; monitor: string; hint: string; vmid: number }>();
  /**
   * Drops a card: its pending proposal goes too, so an old button that stays on a message says it expired. The monitor's
   * note goes back to the hint without "Tap Confirm", so a later card for another guest is never shown beside a stale invitation.
   */
  const dropCard = (batchId: string): void => {
    const card = restartCards.get(batchId);
    if (card) {
      mediaPending.take(card.id);
      setNote(batchId, card.monitor, card.hint);
    }
    restartCards.delete(batchId);
  };
  /**
   * Removes every "Tap Confirm" invitation from a batch's notes. The invitation is saved with the note, and a restart of
   * Reflex loses the card it pointed to, so a restored invitation has no button behind it and must not sit beside a new one.
   */
  const INVITE = /\nTap Confirm to start a restart of guest \d+\..*$/s;
  const stripInvites = (batch: AlertBatch): void => {
    for (const [monitor, st] of Object.entries(batch.monitors)) {
      if (st.note && INVITE.test(st.note)) setNote(batch.id, monitor, st.note.replace(INVITE, ''));
    }
  };
  const rowsFor = (batch: AlertBatch): ReturnType<typeof proposalRow>[] => {
    const card = restartCards.get(batch.id);
    if (!card) {
      stripInvites(batch);
      return [];
    }
    // The row belongs to the monitor that earned it. Once that one recovers, or the proposal expired or was used, it goes.
    if (!mediaPending.peek(card.id) || batch.monitors[card.monitor]?.recoveredAt !== undefined) {
      dropCard(batch.id);
      return [];
    }
    // The button names its guest. A long incident drops every hint, and the Confirm must still say what it starts.
    return [proposalRow(card.id, `Confirm: restart guest ${card.vmid}`)];
  };
  const editBatch = (dm: DMChannel, batch: AlertBatch, detail: string): Promise<boolean> =>
    serial(batch.id, async () => {
      // The rows first: retiring a card rewrites the note the render below shows.
      const rows = rowsFor(batch);
      const text = changes?.get() ?? '';
      const embed = renderBatch(batch, detail, Date.now(), text);
      const log = snapshotBatch(batch, detail, embed);
      const ok = await editInPlace(dm, batch.messageId!, embed, rows);
      // A failed edit sends a fresh message with no row, so the old message keeps its button. Expire the card so that button says so.
      if (!ok) dropCard(batch.id);
      if (ok) log();
      return ok;
    });

  /**
   * After the DM is out, ask the model for a hint and edit it in. Never awaited by the webhook, never throws,
   * and skipped for a monitor that already has a note, has recovered, or has no message to edit.
   */
  const hinting = new Set<string>();
  function addHint(dm: DMChannel, batchId: string, monitor: string, detail: string): void {
    if (!triager) return;
    // One model call per outage of a monitor in an incident message: a repeated DOWN heartbeat must not start
    // another, also after the model said no action or failed. The key holds the outage's start, so a monitor that
    // recovers and goes down again in the same message is asked again. A key leaves the set when its incident
    // closes, when the limiter skipped the call, and when the edit that would show the hint failed.
    const open = activeBatches();
    for (const k of hinting) if (!open.some((b) => b.id === k.slice(0, k.indexOf('\u0000')))) hinting.delete(k);
    const state = open.find((b) => b.id === batchId)?.monitors[monitor];
    const key = `${batchId}\u0000${monitor}\u0000${state?.since ?? ''}`;
    if (hinting.has(key) || state?.note) return;
    hinting.add(key);
    void (async () => {
      try {
        const result = await triager({ monitor, detail });
        if (result === TRIAGE_BUSY) {
          hinting.delete(key);
          return;
        }
        const hint = triageNote(result);
        if (!hint) return;
        // Offered only when Pulse's reads name a running guest, this host has a token and lists the guest, and the
        // alert says to act. The tap starts a request that still waits on Pedro's lab-write approval.
        const vmid = result?.act ? result.restartVmid : undefined;
        const offer = vmid !== undefined && restartCardConfigured() && config.labAction.restartVmids.includes(vmid) ? vmid : undefined;
        await serial(batchId, async () => {
          const batch = activeBatches().find((b) => b.id === batchId);
          const state = batch?.monitors[monitor];
          if (!batch?.messageId || !state || state.recoveredAt !== undefined || state.note) return;
          // ⚠ ONE CONFIRM BUTTON, ONE GUEST. A coalesced incident can hold two listed guests, and the row's proposal names the
          // first. Only the hint whose guest the row holds invites the tap; a later one says nothing, so no text asks Pedro to
          // confirm a guest the button does not start.
          let invited = false;
          if (offer !== undefined && !restartCards.has(batchId)) {
            stripInvites(batch);
            const proposal: Proposal = { action: 'guest_restart', vmid: offer, label: `Start a restart of guest ${offer}`, confirm: true };
            restartCards.set(batchId, { id: mediaPending.add(proposal), monitor, hint, vmid: offer });
            invited = true;
          }
          setNote(batchId, monitor, invited ? `${hint}\nTap Confirm to start a restart of guest ${offer}. You then approve it on GitHub (lab-write), and it runs only while this monitor stays down.` : hint);
          const rows = rowsFor(batch);
          const text = changes?.get() ?? '';
          const embed = renderBatch(batch, detail, Date.now(), text);
          const log = snapshotBatch(batch, detail, embed);
          if (await editInPlace(dm, batch.messageId, embed, rows)) {
            // The hint arrives after the DM, so the log line that says it was shown is written here.
            log();
          } else {
            dropCard(batchId);
            setNote(batchId, monitor, '');
            hinting.delete(key);
          }
        });
      } catch (err) {
        logger.warn(`[alert] triage hint for ${monitor} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
  }

  /**
   * The DM path for a DOWN, shared by a normal DOWN and a held one whose deadline passed.
   *
   * With a triager, a hint is edited in after the DM goes out (addHint). The DM itself never waits for the model.
   */
  async function sendDown(dm: DMChannel, monitor: string, detail: string, note?: string, since?: number) {
    // A slow Loki must not hold a DOWN: wait one second at most, and use what the cache holds.
    if (changes) await Promise.race([changes.refresh(), new Promise((r) => setTimeout(r, 1000))]);
    const announced = isInBatch(monitor);
    const { batch, action } = recordDown(monitor, { since });
    if (note) setNote(batch.id, monitor, note);
    if (action === 'edit' && batch.messageId && (await editBatch(dm, batch, detail))) {
      alertDms.inc({ action: 'edited', status: 'success' });
      alertBatchesOpen.set(size());
      addHint(dm, batch.id, monitor, detail);
      return { action: 'edited' as const, messageId: batch.messageId };
    }
    const text = changes?.get() ?? '';
    const embed = renderBatch(batch, detail, Date.now(), text);
    const log = snapshotBatch(batch, detail, embed);
    const messageBefore = batch.messageId;
    let sent: Awaited<ReturnType<DMChannel['send']>>;
    try {
      sent = await dm.send({ embeds: [embed] });
    } catch (err) {
      // A monitor that no message shows must not count as open: the reconcile sweep skips an open one, so
      // nothing would ever announce it. One that an earlier message already shows keeps its entry.
      // A concurrent DOWN can attach a new message while this send is in flight, and that message counts too.
      const shownMeanwhile = batch.messageId !== messageBefore;
      if (!shownMeanwhile && (!announced || !batch.messageId)) discardDown(monitor);
      throw err;
    }
    log();
    attachMessage(batch.id, dm.id, sent.id);
    alertDms.inc({ action: 'sent', status: 'success' });
    alertBatchesOpen.set(size());
    addHint(dm, batch.id, monitor, detail);
    return { action: 'sent' as const, messageId: sent.id };
  }

  /**
   * The deadline passed with no settled outcome: tell Pedro, then forget the hold.
   *
   * - No UP so far: send the DOWN with the extra line. The hold is taken right after the send
   *   lands, in the same tick, so the red message and the ordinary batch machinery take over.
   * - The UP already arrived (`upAt`): send one green "recovered after N" message with the same
   *   line. There is no DOWN message to edit, so nothing is left half done.
   * A failure at any point leaves the hold and any batch entry undone, and retries. While the
   * attempt is in flight, a repeated DOWN answers "held" and an UP waits for it, then takes
   * the ordinary path against the message that now exists.
   */
  async function expire(monitor: string): Promise<void> {
    timers.delete(monitor);
    if (!getHold(monitor) || announcing.has(monitor)) return;
    // Restored holds arm at startup, before the client logs in. A client without isReady
    // (a test double) counts as ready.
    if (client.isReady?.() === false) {
      retry(monitor);
      return;
    }
    const attempt = (async () => {
      const user = await client.users.fetch(config.discord.ownerUserId);
      const dm = (await user.createDM()) as DMChannel;
      const hold = getHold(monitor);
      if (!hold) return; // released while Discord was being reached: nothing to send
      const s = stats(monitor);
      const usual = s ? `usually back in ${seconds(s.meanMs)} ± ${seconds(s.sdMs)} (${s.n} nights)` : 'no recovery history yet';
      const note = `↳ held in ${hold.window}; ${usual}; the ${seconds(hold.deadlineAt - hold.since)} deadline passed`;
      if (hold.upAt !== undefined) {
        const took = Math.max(0, Math.round((hold.upAt - hold.since) / 1000));
        const embed = new EmbedBuilder()
          .setColor(COLOR_UP)
          .setTitle(`🟢 UP — ${monitor}`)
          .setDescription(`recovered after ${humanise(took)}\n${note}`)
          .setTimestamp(new Date());
        const record = stampStandalone(embed, 'up', monitor, note);
        await dm.send({ embeds: [embed] });
        record();
        alertDms.inc({ action: 'sent', status: 'success' });
        takeHold(monitor);
        logger.info(`[alert] decision=deadline monitor=${monitor} window="${hold.window}" recoveredAfterMs=${hold.upAt - hold.since} outcome=recovered_late`);
        alertDecisions.inc({ decision: 'deadline', outcome: 'recovered_late' });
        return;
      }
      await sendDown(dm, monitor, hold.detail, note, hold.since);
      takeHold(monitor);
      logger.info(`[alert] decision=deadline monitor=${monitor} window="${hold.window}" deadlineMs=${hold.deadlineAt - hold.since} outcome=alerted`);
      alertDecisions.inc({ decision: 'deadline', outcome: 'alerted' });
    })();
    announcing.set(monitor, attempt.then(() => undefined, () => undefined));
    try {
      await attempt;
    } catch (err) {
      alertDecisions.inc({ decision: 'deadline', outcome: 'error' });
      logger.error(`[alert] held DOWN for ${monitor} passed its deadline and could not be announced, retrying in ${retryMs / 1000}s: ${err instanceof Error ? err.message : String(err)}`);
      if (getHold(monitor)) retry(monitor);
    } finally {
      announcing.delete(monitor);
    }
  }

  function retry(monitor: string): void {
    clearTimeout(timers.get(monitor));
    const timer = setTimeout(() => void expire(monitor), retryMs);
    timer.unref?.();
    timers.set(monitor, timer);
  }

  function arm(monitor: string, deadlineAt: number): void {
    clearTimeout(timers.get(monitor));
    const timer = setTimeout(() => void expire(monitor), Math.max(0, deadlineAt - Date.now()));
    timer.unref?.();
    timers.set(monitor, timer);
  }

  // Restart while holding: a deadline already past sends at once (arm clamps to 0). With the reconcile
  // sweep on, it waits for the first sweep, which releases a hold whose UP was lost while Reflex was down.
  const earliest = config.alerts.reconcileKumaUrl ? Date.now() + RESTORE_GRACE_MS : 0;
  for (const hold of activeHolds()) arm(hold.monitor, Math.max(hold.deadlineAt, earliest));

  return async function alertHandler(req: Request, res: Response): Promise<void> {
    // ⚠ Bearer, not HMAC — see the module docstring. Compared with a length check
    // first so a wrong-length token cannot be distinguished by timing alone.
    const expected = config.httpServer.alertToken;
    const got = (req.header('authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!expected || got.length !== expected.length || got !== expected) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }

    const parsed = AlertSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'bad payload', detail: parsed.error.issues.slice(0, 3) });
      return;
    }

    const monitor = parsed.data.monitor?.name ?? 'unknown monitor';
    const status = parsed.data.heartbeat?.status;
    const detail = parsed.data.heartbeat?.msg ?? parsed.data.msg ?? '';
    const down = status === 0;
    const up = status === 1;

    // The hold and release decisions touch no Discord state, so they run before the DM is
    // opened: a Discord outage cannot turn a silent hold into a 502 or leave a stale hold.
    if (down) {
      // PET-492: a DOWN that starts inside a maintenance window is held, not sent. A
      // monitor already in an open batch or already held skips the decision, and any error
      // in it falls through to today's path: fail open, never mute an outage.
      try {
        const received = Date.now();
        const held = getHold(monitor);
        if (held) {
          // A DOWN after a late UP: the monitor is down again, so the recorded UP is void.
          if (held.upAt !== undefined) markHoldUp(monitor, undefined);
          res.json({ ok: true, action: 'held', monitor });
          return;
        }
        const window = isInBatch(monitor) ? null : decider.isMaintenance(heartbeatTime(parsed.data.heartbeat?.time, received));
        if (window) {
          const wait = deadlineMs(monitor);
          addHold({ monitor, since: received, deadlineAt: received + wait, window, detail });
          arm(monitor, received + wait);
          logger.info(`[alert] decision=held monitor=${monitor} window="${window}" heartbeat=${parsed.data.heartbeat?.time ?? 'none'} deadlineMs=${wait}`);
          alertDecisions.inc({ decision: 'held', outcome: 'pending' });
          res.json({ ok: true, action: 'held', monitor, deadlineMs: wait });
          return;
        }
      } catch (err) {
        alertDecisions.inc({ decision: 'held', outcome: 'error' });
        logger.error(`[alert] maintenance decision failed for ${monitor}, alerting as usual: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (up) {
      // An UP that lands while the deadline DM is in flight waits for it, then takes the
      // ordinary path below against the message that now exists.
      while (announcing.has(monitor)) await announcing.get(monitor);
      // A held DOWN that recovers before its deadline is released with no DM, and its
      // recovery time trains the deadline.
      const hold = getHold(monitor);
      if (hold) {
        const now = Date.now();
        if (now <= hold.deadlineAt) {
          takeHold(monitor);
          clearTimeout(timers.get(monitor));
          timers.delete(monitor);
          const took = now - hold.since;
          try {
            // A replayed UP is timed by the sweep, not by the service, so it does not train the deadline.
            if (detail !== REPLAYED_UP) addSample(monitor, took);
          } catch (err) {
            logger.error(`[alert] cannot record the recovery of ${monitor}: ${err instanceof Error ? err.message : String(err)}`);
          }
          logger.info(`[alert] decision=released monitor=${monitor} window="${hold.window}" recoveryMs=${took} outcome=recovered`);
          alertDecisions.inc({ decision: 'released', outcome: 'recovered' });
          res.json({ ok: true, action: 'released', monitor, recoveryMs: took });
          return;
        }
        // The deadline passed and the DM has not gone out yet (Discord down, or a restored
        // hold before login). Pedro hears of the outage in one "recovered after N" message.
        // A late recovery does not train the deadline.
        markHoldUp(monitor, now);
        clearTimeout(timers.get(monitor));
        void expire(monitor);
        res.json({ ok: true, action: 'recovered_late', monitor, recoveryMs: now - hold.since });
        return;
      }
    }

    try {
      // ⚠ THIS IS THE LINE THE WHOLE DESIGN RESTS ON. createDM opens a DM the app did
      // not have. Discord permits it with no mutual guild and no prior contact —
      // verified 2026-09-09 against 0 guilds, which the documentation does not promise.
      // A failure here is logged loudly and returned as 502 rather than swallowed,
      // because an alert path that quietly 403s is the exact bug this route ends.
      // Discord can blip while Kuma sends one webhook and never sends it again, so try again before the 502.
      const dm = await withRetry(async () => {
        const user = await client.users.fetch(config.discord.ownerUserId);
        return (await user.createDM()) as DMChannel;
      }, { tries: 3, baseMs: 1000 });

      const deliver = async (embed: Embed, batchId?: string, after?: () => void) => {
        const sent = await dm.send({ embeds: [embed] });
        after?.();
        if (batchId) attachMessage(batchId, dm.id, sent.id);
        alertDms.inc({ action: 'sent', status: 'success' });
        alertBatchesOpen.set(size());
        res.json({ ok: true, action: 'sent', monitor, channelId: dm.id, messageId: sent.id });
      };

      if (down) {
        const sent = await sendDown(dm, monitor, detail);
        logger.info(`[alert] decision=${sent.action} monitor=${monitor} status=down heartbeat=${parsed.data.heartbeat?.time ?? 'none'}`);
        res.json({ ok: true, action: sent.action, monitor, channelId: dm.id, messageId: sent.messageId });
        return;
      }

      if (up) {
        const { batch } = recordUp(monitor);
        if (batch?.messageId) {
          if (await editBatch(dm, batch, detail)) {
            alertDms.inc({ action: 'edited', status: 'success' });
            alertBatchesOpen.set(size());
            res.json({ ok: true, action: 'edited', monitor, messageId: batch.messageId });
            return;
          }
        }
        // A recovery for an outage this process never saw (PET-436). Fold it into the open
        // or most recent incident message, or open one message that the rest of the burst
        // folds into, instead of posting a DM per monitor.
        const orphan = batch ? null : foldOrphanUp(monitor);
        if (orphan && !orphan.isNew && orphan.batch.messageId) {
          if (await editBatch(dm, orphan.batch, detail)) {
            alertDms.inc({ action: 'edited', status: 'success' });
            res.json({ ok: true, action: 'edited', monitor, messageId: orphan.batch.messageId });
            return;
          }
        }
        const embed = orphan
          ? renderBatch(orphan.batch, detail)
          : new EmbedBuilder().setColor(COLOR_UP).setTitle(`🟢 UP — ${monitor}`).setTimestamp(new Date());
        if (!orphan && detail) embed.setDescription(`\`\`\`${detail.slice(0, 900)}\`\`\``);
        const after = orphan ? snapshotBatch(orphan.batch, detail, embed) : stampStandalone(embed, 'up', monitor, detail);
        await deliver(embed, orphan?.batch.id, after);
        return;
      }

      // PENDING and MAINTENANCE are neither an outage nor a recovery, so they are not
      // grouped and never edit an incident.
      const embed = new EmbedBuilder()
        .setColor(COLOR_OTHER)
        .setTitle(`🟡 ${monitor}`)
        .setTimestamp(new Date());
      if (detail) embed.setDescription(`\`\`\`${detail.slice(0, 900)}\`\`\``);
      await deliver(embed, undefined, stampStandalone(embed, 'info', monitor, detail));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      alertDms.inc({ action: down ? 'sent' : 'edited', status: 'failure' });
      logger.error(`/v1/alert could not DM the owner: ${message}`);
      res.status(502).json({ error: 'discord delivery failed', detail: message.slice(0, 300) });
    }
  };
}

export default createAlertHandler;

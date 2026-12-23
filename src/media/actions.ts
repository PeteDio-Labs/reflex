/**
 * Pending changes for the media assistant (PET-869): the Confirm and Cancel buttons.
 *
 * ⚠ A TAP IS THE ONLY WAY A CHANGE RUNS. The model proposes, this store holds the proposal,
 * and a button press by the owner takes it out and runs it once. A button the owner never
 * pressed, a second press, a press after the ten-minute expiry and a press by anyone else
 * each run nothing, and each says so.
 *
 * ⚠ THE BUTTON NAMES AN ID, NOT AN ACTION. The customId holds a random id; the action and
 * its arguments stay in this process's memory, so a forged customId cannot name a different
 * title or target. A restart empties the store, and old buttons then say they expired.
 */
import { randomBytes } from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { actBlocklist, actDownload, actGrabRelease, actMedia, actPlexRefresh, actReplace, actSeerrSync, type MediaClientConfig } from '../clients/mediaAgent.js';
import { runUpdate } from '../clients/githubActions.js';
import { startGuestRestart } from '../clients/labAction.js';
import type { UpdateOutcome } from '../clients/githubActions.js';
import type { Proposal } from '../lab/tools/propose.js';

export const MEDIA_BUTTON_PREFIX = 'media';
export const PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING = 20;

export class PendingStore {
  private items = new Map<string, { proposal: Proposal; at: number }>();
  constructor(
    private ttlMs = PENDING_TTL_MS,
    private now: () => number = Date.now,
  ) {}

  add(proposal: Proposal): string {
    this.sweep();
    // The oldest goes first when the owner never taps, so the store cannot grow without bound.
    while (this.items.size >= MAX_PENDING) this.items.delete(this.items.keys().next().value as string);
    const id = randomBytes(8).toString('hex');
    this.items.set(id, { proposal, at: this.now() });
    return id;
  }

  /** Reads a proposal without consuming it. */
  peek(id: string): Proposal | undefined {
    const hit = this.items.get(id);
    return hit && this.now() - hit.at <= this.ttlMs ? hit.proposal : undefined;
  }

  /** Removes and returns the proposal. A second take of the same id returns nothing. */
  take(id: string): Proposal | undefined {
    const hit = this.items.get(id);
    this.items.delete(id);
    if (!hit || this.now() - hit.at > this.ttlMs) return undefined;
    return hit.proposal;
  }

  get size(): number {
    return this.items.size;
  }

  private sweep(): void {
    for (const [id, v] of this.items) if (this.now() - v.at > this.ttlMs) this.items.delete(id);
  }
}

export const mediaPending = new PendingStore();

/** `confirmLabel` names what the tap does (the restart card puts its guest here), so the target stays on the button when a long message drops its hints. */
export function proposalRow(id: string, confirmLabel = 'Confirm'): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${MEDIA_BUTTON_PREFIX}:ok:${id}`).setLabel(confirmLabel).setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`${MEDIA_BUTTON_PREFIX}:no:${id}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
  );
}

export function parseButton(customId: string): { verb: 'ok' | 'no'; id: string; pick?: number } | null {
  const pick = /^media:pick:([0-9a-f]{16}):([0-3])$/.exec(customId);
  if (pick) return { verb: 'ok', id: pick[1]!, pick: Number(pick[2]) };
  const m = /^media:(ok|no):([0-9a-f]{16})$/.exec(customId);
  return m ? { verb: m[1] as 'ok' | 'no', id: m[2]! } : null;
}

/** A clarification card: one button per option. The tap re-asks with that option's reply. */
export function choiceRow(id: string, options: Array<{ label: string }>): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    ...options.slice(0, 4).map((o, i) => new ButtonBuilder().setCustomId(`${MEDIA_BUTTON_PREFIX}:pick:${id}:${i}`).setLabel(o.label.slice(0, 80)).setStyle(ButtonStyle.Primary)),
  );
}

export type ProposalResult =
  | { kind: 'text'; ok: boolean; text: string }
  | { kind: 'update'; mode: 'check' | 'apply'; target: string; outcome: UpdateOutcome };

export interface RunDeps {
  act?: typeof actMedia;
  download?: typeof actDownload;
  replace?: typeof actReplace;
  plexRefresh?: typeof actPlexRefresh;
  seerrSync?: typeof actSeerrSync;
  grabRelease?: typeof actGrabRelease;
  blocklist?: typeof actBlocklist;
  restart?: typeof startGuestRestart;
  update?: typeof runUpdate;
  media: MediaClientConfig;
  onStarted?: (url: string) => Promise<void>;
}

/** Runs one proposal. A failure comes back as a result that says it failed, never as silence. */
export async function runProposal(p: Proposal, deps: RunDeps): Promise<ProposalResult> {
  if (p.action === 'subtitles') {
    const out = await (deps.act ?? actMedia)(p.kind, p.id, deps.media);
    if (out.kind === 'done') return { kind: 'text', ok: true, text: `${p.title}: ${out.message}` };
    if (out.kind === 'not-configured') return { kind: 'text', ok: false, text: 'The media assistant is not configured on this host (`LAB_ASK_TOKEN` is empty). Nothing ran.' };
    return { kind: 'text', ok: false, text: `The subtitle search did not run: ${out.reason.slice(0, 300)}` };
  }
  if (p.action === 'choose') return { kind: 'text', ok: false, text: 'A clarification card has no action to run.' };
  if (p.action === 'guest_restart') {
    const run = await (deps.restart ?? startGuestRestart)(p.vmid);
    // Say what happened, not what is hoped: the restart has NOT run. It waits for the lab-write tap.
    return { kind: 'text', ok: true, text: `Restart request for guest ${p.vmid} started. Nothing has restarted yet: approve it on the lab-write page to run it. ${run.found ? '' : 'I could not find the run, so this is the workflow page. '}${run.url}` };
  }
  if (p.action === 'blocklist') {
    const out = await (deps.blocklist ?? actBlocklist)(p.title, { queueIds: p.queueIds }, deps.media);
    if (out.kind === 'done') return { kind: 'text', ok: true, text: `${p.title}: ${out.message}` };
    if (out.kind === 'not-configured') return { kind: 'text', ok: false, text: 'The media assistant is not configured on this host (`LAB_ASK_TOKEN` is empty). Nothing ran.' };
    return { kind: 'text', ok: false, text: `The blocklist did not run: ${out.reason.slice(0, 300)}` };
  }
  if (p.action === 'grab_release') {
    const out = await (deps.grabRelease ?? actGrabRelease)(p.title, { guid: p.guid, indexerId: p.indexerId }, deps.media);
    if (out.kind === 'done') return { kind: 'text', ok: true, text: `${p.title}: ${out.message}` };
    if (out.kind === 'not-configured') return { kind: 'text', ok: false, text: 'The media assistant is not configured on this host (`LAB_ASK_TOKEN` is empty). Nothing ran.' };
    return { kind: 'text', ok: false, text: `The grab did not run: ${out.reason.slice(0, 300)}` };
  }
  if (p.action === 'seerr_sync') {
    const out = await (deps.seerrSync ?? actSeerrSync)(deps.media);
    if (out.kind === 'done') return { kind: 'text', ok: true, text: out.message };
    if (out.kind === 'not-configured') return { kind: 'text', ok: false, text: 'The media assistant is not configured on this host (`LAB_ASK_TOKEN` is empty). Nothing ran.' };
    return { kind: 'text', ok: false, text: `The seerr sync did not run: ${out.reason.slice(0, 300)}` };
  }
  if (p.action === 'plex_refresh') {
    const out = await (deps.plexRefresh ?? actPlexRefresh)(p.section, deps.media);
    if (out.kind === 'done') return { kind: 'text', ok: true, text: `${p.title}: ${out.message}` };
    if (out.kind === 'not-configured') return { kind: 'text', ok: false, text: 'The media assistant is not configured on this host (`LAB_ASK_TOKEN` is empty). Nothing ran.' };
    return { kind: 'text', ok: false, text: `The Plex refresh did not run: ${out.reason.slice(0, 300)}` };
  }
  if (p.action === 'replace') {
    const out = await (deps.replace ?? actReplace)(p.title, { fileId: p.fileId, grabId: p.grabId, ...(p.year !== undefined ? { year: p.year } : {}) }, deps.media);
    if (out.kind === 'done') return { kind: 'text', ok: true, text: `${p.title}: ${out.message}` };
    if (out.kind === 'not-configured') return { kind: 'text', ok: false, text: 'The media assistant is not configured on this host (`LAB_ASK_TOKEN` is empty). Nothing ran.' };
    return { kind: 'text', ok: false, text: `The replacement did not run: ${out.reason.slice(0, 300)}` };
  }
  if (p.action === 'download') {
    const out = await (deps.download ?? actDownload)(p.title, p.season, p.kind === 'series' ? 'series' : 'movie', deps.media);
    if (out.kind === 'done') return { kind: 'text', ok: true, text: `${p.title}: ${out.message}` };
    if (out.kind === 'not-configured') return { kind: 'text', ok: false, text: 'The media assistant is not configured on this host (`LAB_ASK_TOKEN` is empty). Nothing ran.' };
    return { kind: 'text', ok: false, text: `The download search did not run: ${out.reason.slice(0, 300)}` };
  }
  const mode = p.action === 'update_check' ? 'check' : 'apply';
  const outcome = await (deps.update ?? runUpdate)(mode, p.target, false, {
    onStarted: async (run) => {
      await deps.onStarted?.(run.url);
    },
  });
  return { kind: 'update', mode, target: p.target, outcome };
}

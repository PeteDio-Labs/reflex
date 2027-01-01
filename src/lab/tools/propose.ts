/**
 * request_action (PET-869): how the model asks for a change.
 *
 * ⚠ THIS TOOL CHANGES NOTHING. It validates a request and returns a proposal. The server
 * hands the proposal to Reflex, which shows a Confirm button, and a tap by the owner runs
 * it. A model that is steered by a title, a torrent name or a tracker message can propose,
 * and it still cannot act.
 *
 * ⚠ NINE ACTIONS EXIST, each fully specified: a subtitle search and a download search, each for ONE
 * title that resolved to ONE library item,  a blocklist of one title's failing downloads, a held-release grab (one movie release rejected only for the seeder minimum), a Plex library refresh (scans one section, deletes nothing), a movie replacement (deletes one wrong movie's file), an update check, an update apply for one named target, and
 * `choose`, a clarification card that changes nothing. A title that matches several items does not
 * throw and is not guessed: it becomes a `choose` card of the candidates, and the tap re-asks.
 */
import { z } from 'zod';
import { listItems, matchTitle, type Item, type BazarrConfig, type BazarrKind } from './bazarr.js';
import { previewBlocklistViaTracerr, previewGrabViaTracerr, previewReplaceViaTracerr, refreshPlexViaTracerr, searchMissingViaTracerr, seerrSyncViaTracerr, type PlexSection, type TracerrConfig } from './tracerr.js';
import { LabToolError, type LabTool } from './types.js';

/** How tracerr compares titles: no accents, no leading article, & as and, punctuation as a space. */
const tracerrNorm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/^(the|a|an)\s+/, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * The sentence to add under an answer when a proposal was refused, or null. The model has dropped a refusal
 * before, so the reply does not depend on it. A badly formed call ("needs a title") is the model's to fix.
 */
export function refusalLine(error: string): string | null {
  if (!/nothing was changed|tracerr /i.test(error)) return null;
  const reason = error
    .replace(/^(request_action: )+/, '')
    .replace(/^nothing was changed\. Tell the user why.*?Reason: /s, '')
    .replace(/ Tell the user\b.*$/s, '')
    .replace(/^tracerr would not [a-z ]+the [a-z]+: /, '');
  return `Nothing was started: ${reason}`;
}

/** Mirrors UPDATE_TARGETS in src/clients/githubActions.ts. A test keeps the two equal. */
export const PROPOSE_TARGETS = ['plex', 'sonarr', 'radarr', 'prowlarr', 'bazarr', 'arr', 'plex-and-arr'] as const;
export const PROPOSE_TOOL = 'request_action';

export type Proposal =
  | { action: 'subtitles'; kind: BazarrKind; id: number; title: string; label: string; confirm: true }
  | { action: 'download'; kind: BazarrKind; title: string; season?: number; preview?: string; label: string; confirm: true }
  | { action: 'replace'; title: string; year?: number; fileId: number; grabId: number; file: string | null; release: string; label: string; confirm: true }
  | { action: 'blocklist'; title: string; queueIds: number[]; preview: string; label: string; confirm: true }
  | { action: 'grab_release'; title: string; guid: string; indexerId: number; release: string; seeders: number; label: string; confirm: true }
  | { action: 'plex_refresh'; section: PlexSection; title: string; preview?: string; label: string; confirm: true }
  | { action: 'guest_restart'; vmid: number; label: string; confirm: true }
  | { action: 'seerr_sync'; preview?: string; label: string; confirm: true }
  | { action: 'choose'; label: string; options: Array<{ label: string; reply: string }>; confirm: false }
  | { action: 'update_check'; target: (typeof PROPOSE_TARGETS)[number]; label: string; confirm: false }
  | { action: 'update_apply'; target: (typeof PROPOSE_TARGETS)[number]; label: string; confirm: true };

/**
 * One library item for a title, or a card. An exact or partial match resolves. A match that needed a
 * typo fix never runs: it becomes a "Did you mean" card, so a tired tap cannot search the wrong show.
 */
function resolve(items: Item[], title: string, kind: BazarrKind | undefined, reply: (m: Item) => string): { item: Item } | { card: Proposal } | { none: true } {
  const pool = kind ? items.filter((i) => i.kind === kind) : items;
  const dup = (m: Item) => pool.filter((x) => x.title === m.title).length > 1;
  const name = (m: Item) => `${m.title}${dup(m) ? ` (${m.kind})` : ''}`.slice(0, 40);
  const card = (label: string, ms: Item[]): Proposal => ({ action: 'choose', label, options: ms.slice(0, 4).map((m) => ({ label: name(m), reply: reply(m) })), confirm: false });
  const sure = matchTitle(pool, title, { typo: false });
  if (sure.length === 1) return { item: sure[0]! };
  if (sure.length > 1) return { card: card(`Which "${title.slice(0, 60)}" do you mean?`, sure) };
  const near = matchTitle(pool, title);
  if (near.length) return { card: card(`I found no "${title.slice(0, 60)}". Did you mean one of these?`, near) };
  return { none: true };
}

export function proposeActionTool(bazarr: BazarrConfig | undefined, tracerr?: TracerrConfig): LabTool {
  const input = z.object({
    action: z.enum(['subtitles', 'download', 'replace', 'blocklist', 'grab_release', 'plex_refresh', 'seerr_sync', 'choose', 'update_check', 'update_apply']),
    kind: z.enum(['series', 'movie']).optional().describe('For download or subtitles: series or movie, to tell apart two items with one title'),
    season: z.number().int().min(0).max(100).optional().describe('For download of a show: the season number. Leave out for a movie, and for the whole show or all its seasons.'),
    question: z.string().min(3).max(200).optional().describe('For choose: the question to put on the card'),
    options: z
      .array(z.object({ label: z.string().min(1).max(40), reply: z.string().min(3).max(200).describe('A full sentence that answers the question on its own, sent back as the user\'s next message') }))
      .min(2)
      .max(4)
      .optional()
      .describe('For choose: two to four buttons'),
    title: z.string().min(2).max(200).optional().describe('For subtitles: the title to search subtitles for'),
    year: z.number().int().min(1888).max(2200).optional().describe('For replace: the movie\'s release year, when the user or a choice names one, such as "Runner (2019)". Leave out otherwise.'),
    target: z.enum(PROPOSE_TARGETS).optional().describe('For update_check and update_apply: which services'),
  });
  return {
    name: PROPOSE_TOOL,
    description:
      'Propose an action. For subtitles, download, blocklist, grab_release, plex_refresh, replace and update_apply this only asks the user to confirm and does not run it. Use action "download" with a title (and season for a show) when the user asks to get, grab, download or find episodes or a movie. ' +
      'Use action "blocklist" with a title when a download of it is stalled, failed or blocked at import and the user wants it replaced. It removes only the items the app reports as failing, then the app searches again. ' +
      'Use action "grab_release" with a title when the user says a MOVIE is stuck because its releases have too few seeders. It grabs the one release held back only by the seeder minimum, and tracerr refuses any other case. ' +
      'Use action "plex_refresh" with a title when the user says a title is in Radarr or Sonarr but Plex does not show it. It scans that library section on both Plex servers and deletes nothing. ' +
      'Use action "seerr_sync" (no title) when a title is in Plex and playable but seerr shows it as missing or partially available. It starts seerr\'s availability sync, which re-reads Plex, and deletes nothing. ' +
      'Use action "replace" with a title when the user says a MOVIE downloaded as the wrong film or is fake, wrong or the wrong cut. It deletes that movie\'s file and blocklists the release, so never use it for a plain download or for a show. ' +
      'Use action "subtitles" only when the user says subtitles or captions. When you cannot tell which they mean, or a title is unclear, call "choose" with a question and two to four options so the user taps instead of you guessing. ' +
      'Use action "subtitles" with a title to search for missing subtitles, ' +
      '"update_check" with a target only to look (it needs no confirmation), or "update_apply" with a target to install. ' +
      'When the user says update, install or upgrade, call update_apply for the named service, not update_check. ' +
      'Tell the user what you proposed. For subtitles and update_apply, say a Confirm button will follow. For update_check, say the check is starting.',
    input,
    async run({ action, title, target, season: asked, question, options, kind, year }: z.infer<typeof input>) {
      // The model sends season 0 for "all the seasons". Sonarr's season 0 is the specials, which a show may not
      // have, so 0 means the whole show: one card that covers every season with episodes missing.
      const season = asked || undefined;
      if (action === 'choose') {
        if (!question || !options) throw new LabToolError('request_action: choose needs a question and two to four options');
        const proposal: Proposal = { action: 'choose', label: question, options, confirm: false };
        return { source: 'a clarification card', data: { proposal, pending: 'Nothing has run. Buttons appear under your reply. Reply in one short line that asks the question on the card. Do not repeat this note.' } };
      }
      if (action === 'seerr_sync') {
        if (!tracerr) throw new LabToolError('request_action: tracerr is not configured on this host, so the seerr sync cannot run');
        // The dry run refuses before any card when the job is running or missing.
        const preview = await seerrSyncViaTracerr(tracerr, { dryRun: true });
        const proposal: Proposal = { action: 'seerr_sync', preview: preview.slice(0, 300), label: "Run seerr's availability sync", confirm: true };
        return { source: "seerr: the availability-sync job is idle", data: { proposal, pending: "Nothing has run. A Confirm button appears under your reply. Reply in one short line that says Confirm starts seerr's availability sync, which re-reads Plex, and that it starts the sync and does not wait for it. Do not repeat this note." } };
      }
      if (action === 'download' || action === 'subtitles' || action === 'replace' || action === 'plex_refresh' || action === 'grab_release' || action === 'blocklist') {
        if (!title) throw new LabToolError(`request_action: ${action} needs a title`);
        if (!bazarr) throw new LabToolError('request_action: the library list is not configured on this host, so a title cannot be resolved');
        const reply = (m: Item) =>
          action === 'subtitles'
            ? `Search subtitles for the ${m.kind} ${m.title}`
            : action === 'plex_refresh'
              ? `Refresh Plex for the ${m.kind} ${m.title}`
            : action === 'blocklist'
              ? `Replace the failing downloads of ${m.title}`
            : action === 'grab_release'
              ? `Grab the held release of the movie ${m.title}`
            : action === 'replace'
              ? `Replace the file of the movie ${m.title}`
              : `Download ${m.kind === 'series' && season !== undefined ? `season ${season} of ` : ''}the ${m.kind} ${m.title}`;
        if (action === 'replace' && kind === 'series') throw new LabToolError('request_action: replace works on movies only. For a show, ask for a download of the season.');
        const all = await listItems(bazarr);
        // Tracerr ignores a leading article, so "The Runner" and "Runner" are one title to it. Two such movies
        // become a card with their years, and the tap names the year; the write never picks between them.
        let sharedTitle = false;
        let yearUsed: number | undefined;
        let pool = all;
        if (action === 'replace') {
          const q = tracerrNorm(title);
          const same = all.filter((i) => i.kind === 'movie' && tracerrNorm(i.title) === q);
          sharedTitle = same.length > 1;
          // ⚠ A YEAR NEVER FILTERS OUT REAL MATCHES. The model can invent a year the user never typed, so it
          // counts only when it picks exactly one movie whose title is the very title given. A tap on a card
          // gives that pair ("Runner" and 2019). Anything else is ignored and the title decides.
          const given = title.trim().toLowerCase();
          const byYear = year === undefined ? [] : same.filter((i) => i.year === year && i.title.trim().toLowerCase() === given);
          if (sharedTitle && byYear.length === 1) {
            yearUsed = year;
            pool = byYear;
          } else if (sharedTitle) {
            const opt = (i: Item) => ({ label: `${i.title}${i.year ? ` (${i.year})` : ''}`.slice(0, 40), reply: `Replace the file of the movie ${i.title}${i.year ? ` (${i.year})` : ''}` });
            const card: Proposal = { action: 'choose', label: `Which "${title.slice(0, 60)}" do you mean?`, options: same.slice(0, 4).map(opt), confirm: false };
            return { source: `library: "${title.slice(0, 60)}" matches ${same.length} movies`, data: { proposal: card, pending: 'Nothing has run. Buttons appear under your reply. Reply in one short line that asks which movie. Do not repeat this note.' } };
          }
        }
        const r = resolve(pool, title, action === 'replace' ? 'movie' : kind, reply);
        if ('none' in r) throw new LabToolError(`request_action: "${title.slice(0, 60)}" is not in the library, so nothing was changed. Tell the user that in one plain sentence. Do not call choose, and do not name a tool or an error.`);
        if ('card' in r) return { source: `library: "${title.slice(0, 60)}" needs a choice`, data: { proposal: r.card, pending: 'Nothing has run. Buttons appear under your reply. Reply in one short line that asks the question on the card. Do not repeat this note.' } };
        const m = r.item;
        if (action === 'subtitles') {
          const proposal: Proposal = { action: 'subtitles', kind: m.kind, id: m.id, title: m.title, label: `Search subtitles for ${m.title} (${m.missing} missing)`, confirm: true };
          return { source: `Bazarr: one title matched "${title.slice(0, 60)}"`, data: { proposal, pending: 'Nothing has run. A Confirm button appears under your reply. Reply in one short line that names the title and, for a show, the season, then says to tap Confirm. Do not repeat this note.' } };
        }
        if (action === 'plex_refresh') {
          if (!tracerr) throw new LabToolError('request_action: tracerr is not configured on this host, so Plex cannot be refreshed');
          // The section follows the title's kind. The dry run names what will be scanned and refuses before any card if a server will not.
          const section: PlexSection = m.kind === 'movie' ? 'Movies' : 'TV Shows';
          const preview = await refreshPlexViaTracerr(tracerr, section, { dryRun: true });
          const proposal: Proposal = { action: 'plex_refresh', section, title: m.title, preview: preview.slice(0, 300), label: `Refresh the Plex ${section} library for ${m.title}`, confirm: true };
          return { source: `library: one ${m.kind} matched "${title.slice(0, 60)}"`, data: { proposal, pending: 'Nothing has run. A Confirm button appears under your reply. Reply in one short line that names the title and says Confirm scans the whole library section on both Plex servers. Do not repeat this note.' } };
        }
        if (action === 'blocklist') {
          if (!tracerr) throw new LabToolError('request_action: tracerr is not configured on this host, so a download cannot be blocklisted');
          // The dry run names the failing items, so the card says what Confirm will remove. A refusal throws here, before any card.
          const b = await previewBlocklistViaTracerr(tracerr, m.title);
          const proposal: Proposal = { action: 'blocklist', title: m.title, queueIds: b.queueIds, preview: b.text.slice(0, 400), label: `Replace the failing downloads of ${m.title}`, confirm: true };
          return { source: `library: one ${m.kind} matched "${title.slice(0, 60)}"`, data: { proposal, pending: 'Nothing has run. A Confirm button appears under your reply. Reply in one short line that names the title and says Confirm removes its failing downloads and searches again. Do not repeat this note.' } };
        }
        if (action === 'grab_release') {
          if (!tracerr) throw new LabToolError('request_action: tracerr is not configured on this host, so a release cannot be grabbed');
          // The dry run names the release, so the card says what Confirm will grab. A refusal throws here, before any card.
          const g = await previewGrabViaTracerr(tracerr, m.title);
          const proposal: Proposal = { action: 'grab_release', title: m.title, guid: g.guid, indexerId: g.indexerId, release: g.release, seeders: g.seeders, label: `Grab the held release of ${m.title} (Radarr)`, confirm: true };
          return { source: `library: one movie matched "${title.slice(0, 60)}"`, data: { proposal, pending: 'Nothing has run. A Confirm button appears under your reply. Reply in one short line that names the movie and says Confirm overrides the seeder minimum for one release. Do not repeat this note.' } };
        }
        if (action === 'replace') {
          if (!tracerr) throw new LabToolError('request_action: tracerr is not configured on this host, so a movie cannot be replaced');
          // The dry run names the file and the release, so the card says what Confirm will delete. A refusal throws here, before any card.
          const y = yearUsed;
          let p;
          try {
            p = await previewReplaceViaTracerr(tracerr, m.title, y);
          } catch (e) {
            if (!(e instanceof LabToolError)) throw e;
            throw new LabToolError(`request_action: nothing was changed. Tell the user why in one plain sentence, without naming a tool or a card. Reason: ${e.message.slice(0, 300)}`);
          }
          const proposal: Proposal = { action: 'replace', title: m.title, ...(y !== undefined ? { year: y } : {}), fileId: p.fileId, grabId: p.grabId, file: p.file, release: p.release, label: `Replace the file of ${m.title} (Radarr)`, confirm: true };
          return { source: `library: one movie matched "${title.slice(0, 60)}"`, data: { proposal, pending: 'Nothing has run. A Confirm button appears under your reply. Reply in one short line that names the movie and says Confirm will delete its file. Do not repeat this note.' } };
        }
        const sn = m.kind === 'series' ? season : undefined;
        // A dry run first: tracerr says what it would search, so the card names it and a refusal
        // (not a write caller, a movie that already has a file) is said before you tap, not after.
        let preview = '';
        if (tracerr) preview = await searchMissingViaTracerr(tracerr, m.title, sn, { kind: m.kind, dryRun: true });
        const proposal: Proposal = {
          action: 'download',
          kind: m.kind,
          title: m.title,
          ...(sn !== undefined ? { season: sn } : {}),
          ...(preview ? { preview: preview.slice(0, 400) } : {}),
          label: `Search for ${m.kind === 'series' ? (sn !== undefined ? `season ${sn} of ` : 'missing episodes of ') : ''}${m.title} (${m.kind === 'series' ? 'Sonarr' : 'Radarr'})`,
          confirm: true,
        };
        return { source: `library: one title matched "${title.slice(0, 60)}"`, data: { proposal, pending: 'Nothing has run. A Confirm button appears under your reply. Reply in one short line that names the title and, for a show, the season, then says to tap Confirm. Do not repeat this note.' } };
      }
      if (!target || (action !== 'update_check' && action !== 'update_apply')) throw new LabToolError(`request_action: ${action} needs a target (${PROPOSE_TARGETS.join(', ')})`);
      const proposal: Proposal =
        action === 'update_check'
          ? { action, target, label: `Check updates for ${target}`, confirm: false }
          : { action, target, label: `Install updates for ${target}`, confirm: true };
      return {
        source: 'media-updates.yml targets',
        data: { proposal, pending: proposal.confirm ? 'Nothing has run. A Confirm button appears under your reply. Reply in one short line that names the title and, for a show, the season, then says to tap Confirm. Do not repeat this note.' : 'This is a read-only check with nothing to confirm. It runs as soon as you answer, and its report follows. Do not tell the user to confirm.' },
      };
    },
  };
}

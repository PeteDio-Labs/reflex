/**
 * Reflex's client for the media assistant (PET-869). A DM from the owner goes to
 * Pulse's POST /v1/media/ask with the ask bearer, plus the last few turns, and the
 * answer comes back as text.
 *
 * ⚠ ONLY THE ASK BEARER CROSSES, as with /lab. Pulse holds the tracerr, Bazarr and
 * Plex credentials; Reflex sends a question and its history and nothing else.
 */
import type { Proposal } from '../lab/tools/propose.js';
import { outboundRequestIdHeaders } from '../utils/requestId.js';

export interface MediaTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface MediaAnswer {
  answer: string;
  /** Stands for the answer in the chat history, when the answer must not reach a model. */
  remember?: string;
  toolCalls: Array<{ name: string; ok: boolean }>;
  /** Changes the model proposed. None has run. */
  proposals: Proposal[];
  /** The answer hit a limit, was cut, or came back empty. */
  incomplete: boolean;
  /** Why each failed read failed, as Pulse logged it. */
  toolErrors?: Array<{ name: string; error: string }>;
}

export type MediaOutcome = { kind: 'answer'; result: MediaAnswer } | { kind: 'not-configured' } | { kind: 'failed'; reason: string };

export interface MediaClientConfig {
  url: string;
  token: string;
  timeoutMs: number;
}

export async function askMedia(
  question: string,
  history: MediaTurn[],
  cfg: MediaClientConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<MediaOutcome> {
  if (!cfg.token) return { kind: 'not-configured' };
  let res: Response;
  try {
    res = await fetchImpl(`${cfg.url.replace(/\/$/, '')}/v1/media/ask`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json', ...outboundRequestIdHeaders() },
      body: JSON.stringify({ question, history }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (err) {
    const e = err as Error;
    const why = e?.name === 'TimeoutError' ? `no answer within ${Math.round(cfg.timeoutMs / 1000)}s` : `Pulse unreachable (${e?.message ?? e})`;
    return { kind: 'failed', reason: why };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { kind: 'failed', reason: `Pulse answered HTTP ${res.status} with a body that is not JSON` };
  }
  if (!res.ok) {
    const error = (body as { error?: unknown })?.error;
    return { kind: 'failed', reason: `Pulse answered HTTP ${res.status}: ${typeof error === 'string' ? error : 'no reason given'}` };
  }
  const a = body as Partial<MediaAnswer>;
  if (typeof a.answer !== 'string') return { kind: 'failed', reason: 'Pulse answered without an answer field' };
  return {
    kind: 'answer',
    result: {
      answer: a.answer,
      ...(typeof a.remember === 'string' ? { remember: a.remember.slice(0, 200) } : {}),
      toolCalls: Array.isArray(a.toolCalls) ? a.toolCalls : [],
      proposals: parseProposals(a.proposals),
      incomplete: Boolean(a.incomplete),
      toolErrors: Array.isArray(a.toolErrors)
        ? a.toolErrors.filter((e) => typeof e?.name === 'string' && typeof e?.error === 'string')
        : [],
    },
  };
}

const TARGETS = ['plex', 'sonarr', 'radarr', 'prowlarr', 'bazarr', 'arr', 'plex-and-arr'];

/**
 * Keeps only proposals whose every field has the exact shape a button can act on. A
 * malformed one is dropped, never repaired: a button must do what its label says.
 */
export function parseProposals(raw: unknown): Proposal[] {
  if (!Array.isArray(raw)) return [];
  const out: Proposal[] = [];
  for (const p of raw as Array<Record<string, unknown>>) {
    if (out.length >= 3) break;
    // A clarification card's label is the whole question (request_action allows 200): cut at 80 it ended mid-word.
    const label = typeof p?.label === 'string' ? p.label.slice(0, p.action === 'choose' ? 200 : 80) : '';
    if (!label) continue;
    if (p.action === 'subtitles' && (p.kind === 'series' || p.kind === 'movie') && Number.isInteger(p.id) && typeof p.title === 'string') {
      out.push({ action: 'subtitles', kind: p.kind, id: p.id as number, title: p.title.slice(0, 120), label, confirm: true });
    } else if (p.action === 'download' && (p.kind === 'series' || p.kind === 'movie') && typeof p.title === 'string' && (p.season === undefined || (Number.isInteger(p.season) && (p.season as number) >= 0 && (p.season as number) <= 100))) {
      out.push({ action: 'download', kind: p.kind, title: p.title.slice(0, 120), ...(p.season !== undefined ? { season: p.season as number } : {}), ...(typeof p.preview === 'string' ? { preview: p.preview.slice(0, 200) } : {}), label, confirm: true });
    } else if (p.action === 'replace' && typeof p.title === 'string' && p.title.length >= 1 && p.title.length <= 200 && Number.isInteger(p.fileId) && Number.isInteger(p.grabId) && typeof p.release === 'string' && p.release) {
      // The title is the exact string the dry run resolved: never shortened, only display text is.
      out.push({ action: 'replace', title: p.title, ...(Number.isInteger(p.year) ? { year: p.year as number } : {}), fileId: p.fileId as number, grabId: p.grabId as number, file: typeof p.file === 'string' ? p.file : null, release: p.release, label, confirm: true });
    } else if (p.action === 'blocklist' && typeof p.title === 'string' && p.title.length >= 1 && p.title.length <= 200 && Array.isArray(p.queueIds) && p.queueIds.length >= 1 && p.queueIds.length <= 5 && p.queueIds.every((n) => Number.isInteger(n)) && typeof p.preview === 'string') {
      out.push({ action: 'blocklist', title: p.title, queueIds: p.queueIds as number[], preview: p.preview.slice(0, 400), label, confirm: true });
    } else if (p.action === 'grab_release' && typeof p.title === 'string' && p.title.length >= 1 && p.title.length <= 200 && typeof p.guid === 'string' && p.guid && p.guid.length <= 500 && Number.isInteger(p.indexerId) && typeof p.release === 'string' && p.release && Number.isInteger(p.seeders)) {
      out.push({ action: 'grab_release', title: p.title, guid: p.guid, indexerId: p.indexerId as number, release: p.release, seeders: p.seeders as number, label, confirm: true });
    } else if (p.action === 'plex_refresh' && (p.section === 'Movies' || p.section === 'TV Shows') && typeof p.title === 'string' && p.title.length >= 1 && p.title.length <= 200) {
      out.push({ action: 'plex_refresh', section: p.section, title: p.title.slice(0, 120), ...(typeof p.preview === 'string' ? { preview: p.preview.slice(0, 300) } : {}), label, confirm: true });
    } else if (p.action === 'seerr_sync') {
      out.push({ action: 'seerr_sync', ...(typeof p.preview === 'string' ? { preview: p.preview.slice(0, 300) } : {}), label, confirm: true });
    } else if (p.action === 'choose' && Array.isArray(p.options)) {
      const options = (p.options as Array<Record<string, unknown>>)
        .filter((o) => typeof o?.label === 'string' && o.label && typeof o?.reply === 'string' && o.reply)
        .slice(0, 4)
        .map((o) => ({ label: String(o.label).slice(0, 40), reply: String(o.reply).slice(0, 200) }));
      if (options.length >= 2) out.push({ action: 'choose', label, options, confirm: false });
    } else if ((p.action === 'update_check' || p.action === 'update_apply') && typeof p.target === 'string' && TARGETS.includes(p.target)) {
      const target = p.target as (typeof TARGETS)[number] as Extract<Proposal, { target: string }>['target'];
      out.push(p.action === 'update_check' ? { action: 'update_check', target, label, confirm: false } : { action: 'update_apply', target, label, confirm: true });
    }
  }
  return out;
}

export type ActOutcome = { kind: 'done'; message: string } | { kind: 'not-configured' } | { kind: 'failed'; reason: string };

/** Asks Pulse to run the one confirmed write it holds, a Bazarr subtitle search. */
export async function actMedia(
  kind: 'series' | 'movie',
  id: number,
  cfg: MediaClientConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<ActOutcome> {
  if (!cfg.token) return { kind: 'not-configured' };
  let res: Response;
  try {
    res = await fetchImpl(`${cfg.url.replace(/\/$/, '')}/v1/media/act`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json', ...outboundRequestIdHeaders() },
      body: JSON.stringify({ kind, id }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (err) {
    return { kind: 'failed', reason: `Pulse unreachable (${(err as Error)?.message ?? err})` };
  }
  let body: { ok?: unknown; message?: unknown; error?: unknown };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    return { kind: 'failed', reason: `Pulse answered HTTP ${res.status} with a body that is not JSON` };
  }
  if (res.ok && body.ok === true && typeof body.message === 'string') return { kind: 'done', message: body.message };
  return { kind: 'failed', reason: `Pulse answered HTTP ${res.status}: ${typeof body.error === 'string' ? body.error : 'no reason given'}` };
}

/** Asks Pulse to run the confirmed download search for one title, optionally one season. */
export async function actDownload(
  title: string,
  season: number | undefined,
  kind: 'series' | 'movie' | undefined,
  cfg: MediaClientConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<ActOutcome> {
  if (!cfg.token) return { kind: 'not-configured' };
  let res: Response;
  try {
    res = await fetchImpl(`${cfg.url.replace(/\/$/, '')}/v1/media/act`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json', ...outboundRequestIdHeaders() },
      body: JSON.stringify({ action: 'download', title, ...(season !== undefined ? { season } : {}), ...(kind ? { kind } : {}) }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (err) {
    return { kind: 'failed', reason: `Pulse unreachable (${(err as Error)?.message ?? err})` };
  }
  let body: { ok?: unknown; message?: unknown; error?: unknown };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    return { kind: 'failed', reason: `Pulse answered HTTP ${res.status} with a body that is not JSON` };
  }
  if (res.ok && body.ok === true && typeof body.message === 'string') return { kind: 'done', message: body.message };
  return { kind: 'failed', reason: `Pulse answered HTTP ${res.status}: ${typeof body.error === 'string' ? body.error : 'no reason given'}` };
}

/** Asks Pulse to replace one movie's file after a Confirm tap. */
export async function actReplace(
  title: string,
  target: { fileId: number; grabId: number; year?: number },
  cfg: MediaClientConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<ActOutcome> {
  if (!cfg.token) return { kind: 'not-configured' };
  let res: Response;
  try {
    res = await fetchImpl(`${cfg.url.replace(/\/$/, '')}/v1/media/act`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json', ...outboundRequestIdHeaders() },
      body: JSON.stringify({ action: 'replace', title, fileId: target.fileId, grabId: target.grabId, ...(target.year !== undefined ? { year: target.year } : {}) }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (err) {
    return { kind: 'failed', reason: `Pulse unreachable (${(err as Error)?.message ?? err})` };
  }
  let body: { ok?: unknown; message?: unknown; error?: unknown };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    return { kind: 'failed', reason: `Pulse answered HTTP ${res.status} with a body that is not JSON` };
  }
  if (res.ok && body.ok === true && typeof body.message === 'string') return { kind: 'done', message: body.message };
  return { kind: 'failed', reason: `Pulse answered HTTP ${res.status}: ${typeof body.error === 'string' ? body.error : 'no reason given'}` };
}

/** Asks Pulse to grab one held release after a Confirm tap. */
export async function actGrabRelease(
  title: string,
  target: { guid: string; indexerId: number },
  cfg: MediaClientConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<ActOutcome> {
  if (!cfg.token) return { kind: 'not-configured' };
  let res: Response;
  try {
    res = await fetchImpl(`${cfg.url.replace(/\/$/, '')}/v1/media/act`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json', ...outboundRequestIdHeaders() },
      body: JSON.stringify({ action: 'grab_release', title, guid: target.guid, indexerId: target.indexerId }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (err) {
    return { kind: 'failed', reason: `Pulse unreachable (${(err as Error)?.message ?? err})` };
  }
  let body: { ok?: unknown; message?: unknown; error?: unknown };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    return { kind: 'failed', reason: `Pulse answered HTTP ${res.status} with a body that is not JSON` };
  }
  if (res.ok && body.ok === true && typeof body.message === 'string') return { kind: 'done', message: body.message };
  return { kind: 'failed', reason: `Pulse answered HTTP ${res.status}: ${typeof body.error === 'string' ? body.error : 'no reason given'}` };
}

/** Asks Pulse to blocklist the failing downloads of one title after a Confirm tap. */
export async function actBlocklist(
  title: string,
  target: { queueIds: number[] },
  cfg: MediaClientConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<ActOutcome> {
  if (!cfg.token) return { kind: 'not-configured' };
  let res: Response;
  try {
    res = await fetchImpl(`${cfg.url.replace(/\/$/, '')}/v1/media/act`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json', ...outboundRequestIdHeaders() },
      body: JSON.stringify({ action: 'blocklist', title, queueIds: target.queueIds }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (err) {
    return { kind: 'failed', reason: `Pulse unreachable (${(err as Error)?.message ?? err})` };
  }
  let body: { ok?: unknown; message?: unknown; error?: unknown };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    return { kind: 'failed', reason: `Pulse answered HTTP ${res.status} with a body that is not JSON` };
  }
  if (res.ok && body.ok === true && typeof body.message === 'string') return { kind: 'done', message: body.message };
  return { kind: 'failed', reason: `Pulse answered HTTP ${res.status}: ${typeof body.error === 'string' ? body.error : 'no reason given'}` };
}

/** Asks Pulse to scan one Plex library section after a Confirm tap. */
export async function actPlexRefresh(section: 'Movies' | 'TV Shows', cfg: MediaClientConfig, fetchImpl: typeof fetch = fetch): Promise<ActOutcome> {
  if (!cfg.token) return { kind: 'not-configured' };
  let res: Response;
  try {
    res = await fetchImpl(`${cfg.url.replace(/\/$/, '')}/v1/media/act`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json', ...outboundRequestIdHeaders() },
      body: JSON.stringify({ action: 'plex_refresh', section }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (err) {
    return { kind: 'failed', reason: `Pulse unreachable (${(err as Error)?.message ?? err})` };
  }
  let body: { ok?: unknown; message?: unknown; error?: unknown };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    return { kind: 'failed', reason: `Pulse answered HTTP ${res.status} with a body that is not JSON` };
  }
  if (res.ok && body.ok === true && typeof body.message === 'string') return { kind: 'done', message: body.message };
  return { kind: 'failed', reason: `Pulse answered HTTP ${res.status}: ${typeof body.error === 'string' ? body.error : 'no reason given'}` };
}

/** Asks Pulse to start seerr's availability sync after a Confirm tap. */
export async function actSeerrSync(cfg: MediaClientConfig, fetchImpl: typeof fetch = fetch): Promise<ActOutcome> {
  if (!cfg.token) return { kind: 'not-configured' };
  let res: Response;
  try {
    res = await fetchImpl(`${cfg.url.replace(/\/$/, '')}/v1/media/act`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json', ...outboundRequestIdHeaders() },
      body: JSON.stringify({ action: 'seerr_sync' }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (err) {
    return { kind: 'failed', reason: `Pulse unreachable (${(err as Error)?.message ?? err})` };
  }
  let body: { ok?: unknown; message?: unknown; error?: unknown };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    return { kind: 'failed', reason: `Pulse answered HTTP ${res.status} with a body that is not JSON` };
  }
  if (res.ok && body.ok === true && typeof body.message === 'string') return { kind: 'done', message: body.message };
  return { kind: 'failed', reason: `Pulse answered HTTP ${res.status}: ${typeof body.error === 'string' ? body.error : 'no reason given'}` };
}

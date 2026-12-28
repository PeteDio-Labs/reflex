/**
 * A question about a lab guest or an alert, caught before any model (2026-12-28).
 *
 * "What is the problem with the lxc 251 am I being hacked?" reached the media assistant, which
 * holds only media tools. It asked which was meant, read the VPN, seerr, the indexers and the app
 * versions, and answered "No suspicious activity detected". None of those reads looks at guest 251.
 *
 * So code, not a model, picks the subject: a guest named by number or a Reflex alert ID. Code reads
 * that guest and the alerts that name it.
 *
 * ⚠ NO MODEL, AND NO SECURITY VERDICT. Code writes the whole answer: what was read and what was
 * not. No tool here looks inside a guest, and alert text is a sender's words that a model could
 * repeat as an all-clear or act on.
 */
import type { LabTool } from './tools/index.js';

/** Alerts older than this are not "the alert right above". */
export const ALERT_WINDOW_MS = 24 * 60 * 60_000;
const MAX_ALERTS = 3;
const MAX_GUESTS = 3;
/** How many log events are searched. The tool's own cap is for a model; code reads more. */
const POSTS_SEARCHED = 500;
export const NO_VERDICT = 'I can\'t tell you whether you are being hacked. I have no check that looks inside a machine, so this is not an all-clear.';

/** "lxc 251", or a guest's own name such as "code-ide-251". Lab VMIDs start with 1 or 2. */
const GUEST = /\b(?:(?:lxcs?|ct|vms?|guests?|containers?)[\s#-]*|[a-z]+(?:-[a-z]+)*-(?=[12]))(\d{3})\b/gi;
/** An ID as Reflex prints it, or typed in lower case with a digit in it: "Al-Bundy" is neither. */
const ALERT_ID = /\b(?:AL-[0-9A-Z]{5}|al-(?=[a-z]{0,4}\d)[0-9a-z]{5})\b/g;
/** Words that make a question about a named guest a security question. */
const SECURITY = /\b(hack(ed|ing|er|ers)?|breach(ed|es)?|compromised?|intru(ded|der|ders|sions?)|attack(ed|er|ers|ing|s)?|crypto-?min(er|ers|ing)|miners?|mining|malware|virus(es)?|infected|suspicious|safe|secure|security|broken into|broke in|break[- ]?in)\b/i;
/** A break-in word that needs no guest named. "Hackers" and "Attack on Titan" are not among them. */
const BREAK_IN = /\b(hacked|hacking|compromised|breached|intrusions?|intruder|broken? into|broke in|break in|crypto-?miner)\b/i;
/** With nothing named, the question must also be about Pedro's own machines. */
const OWN_LAB = /\b(lab|homelab|server|network|box|machine|node|pve\d*|plex|someone|somebody|anyone|(am i|are we|i am|i'm|we are|we're)( being| getting)?)\b/i;
/** A bare VMID beside a break-in word: "is 251 hacked?". */
const BARE_VMID = /\b(?:is|was|has|my)\s+(?:the\s+)?([12]\d\d)\b/i;
/** A follow-up about the thing already named: "so is it safe?". */
const FOLLOW_UP = /\b(it|that|this|that one|this one)\b/i;
/** A question that asks how the guest is set up gets its config lines too. */
export const CONFIG_WORDS = /\b(config(uration|ured)?|mounts?|disks?|storage|network|ip|cores?|cpus?|memory|ram|features)\b/i;
/** What stands for a code-written answer in the chat's history: the answer quotes alert text, which no model may see. */
export const REMEMBERED = '(Answered from a lab read. The text is not kept.)';
/** A plain question naming these is the media assistant's, even when it names a container. */
const MEDIA_NOUNS = /\b(movies?|shows?|seasons?|episodes?|subtitles?|library|queue|torrents?)\b/i;
/** Ordinary verbs ("get status of LXC 251"): they mean media only beside a hyphenated word that may be a title. */
const MEDIA_VERBS = /\b(download(s|ed|ing)?|grab|get|find|add)\b/i;
/** A guest or alert named outright, not only by a hyphenated word. */
const OUTRIGHT = /\b(?:(?:lxcs?|ct|vms?|guests?|containers?)[\s#-]*\d{3}|AL-[0-9A-Z]{5})\b/i;

export interface LabSubject {
  vmids: number[];
  alertIds: string[];
  security: boolean;
}

/**
 * What the question is about, or null when it is for the assistant: not about a guest, an alert or
 * a break-in. A security follow-up that names nothing ("so is it safe?") takes the subject of the
 * last earlier question that named one.
 */
export function labSubject(question: string, history: ReadonlyArray<{ role: string; content: string }> = []): LabSubject | null {
  const named = (text: string) => ({
    vmids: [...new Set([...text.matchAll(GUEST)].map((m) => Number(m[1])))].slice(0, MAX_GUESTS),
    alertIds: [...new Set([...text.matchAll(ALERT_ID)].map((m) => m[0].toUpperCase()))].slice(0, MAX_ALERTS),
  });
  let { vmids, alertIds } = named(question);
  const security = SECURITY.test(question);
  const media = MEDIA_NOUNS.test(question) || (MEDIA_VERBS.test(question) && !OUTRIGHT.test(question));
  if (vmids.length || alertIds.length) return security || !media ? { vmids, alertIds, security } : null;
  if (!security) return null;
  const bare = BREAK_IN.test(question) ? BARE_VMID.exec(question) : null;
  if (bare) return { vmids: [Number(bare[1])], alertIds: [], security: true };
  const followUp = FOLLOW_UP.test(question) && !MEDIA_NOUNS.test(question) && !MEDIA_VERBS.test(question);
  const ownLab = BREAK_IN.test(question) && OWN_LAB.test(question);
  if (!followUp && !ownLab) return null;
  for (const turn of [...history].reverse()) {
    if (turn.role !== 'user') continue;
    ({ vmids, alertIds } = named(turn.content));
    if (vmids.length || alertIds.length) return { vmids, alertIds, security: true };
  }
  return ownLab ? { vmids: [], alertIds: [], security: true } : null;
}

interface Post {
  ts?: string;
  id?: string;
  kind?: string;
  monitors?: string[];
  detail?: string;
}

interface GuestData {
  vmid?: number;
  name?: string;
  node?: string;
  status?: string;
  uptimeSec?: number;
  cpus?: number;
  memMiB?: number;
  maxMemMiB?: number;
  config?: Record<string, unknown>;
}

export interface LabReadTools {
  getGuest?: LabTool;
  getAlert?: LabTool;
  listPosts?: LabTool;
}

export interface SubjectReads {
  /** One or more lines per thing read, for a phone screen. */
  lines: string[];
  toolCalls: Array<{ name: string; ok: boolean }>;
  toolErrors: Array<{ name: string; error: string }>;
  /** The guests read, as "guest 251 code-ide-251". */
  guests: string[];
}

const eastern = (ts: string | undefined) => {
  const t = Date.parse(ts ?? '');
  return Number.isFinite(t) ? `${new Date(t).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} ET` : 'time unknown';
};
const oneLine = (s: string) => {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > 220 ? `${flat.slice(0, 219)}…` : flat;
};
const age = (sec: number) => (sec >= 86_400 ? `${Math.floor(sec / 86_400)}d` : sec >= 3600 ? `${Math.floor(sec / 3600)}h` : `${Math.floor(sec / 60)}m`);

const byTime = (a: Post, b: Post) => (Date.parse(a.ts ?? '') || 0) - (Date.parse(b.ts ?? '') || 0);

function alertLine(e: Post): string {
  // The text is whatever a sender wrote: quoted as the alert's words, with no live link or mention.
  const said = oneLine(e.detail || (e.monitors ?? []).join(', ')).replace(/[[\]`]/g, '').replace(/:\/\//g, ':\u200b//').replace(/@/g, '@\u200b');
  return `• ${eastern(e.ts)} ${e.id ?? ''} (${e.kind ?? 'post'}) says "${said}"`;
}

function mentions(e: Post, vmid: number, name: string | undefined): boolean {
  const text = `${(e.monitors ?? []).join(' ')} ${e.detail ?? ''}`.toLowerCase();
  if (name && text.includes(name.toLowerCase())) return true;
  return new RegExp(`(\\b(lxc|ct|vm|guest|container)[\\s#-]*|\\.|[a-z]-)${vmid}\\b`).test(text);
}

/** Reads the named alerts, the named guests and the recent posts that mention them. A failed read is a line, never a gap. */
export async function readSubject(subject: LabSubject, tools: LabReadTools, now: () => number = Date.now, withConfig = false): Promise<SubjectReads> {
  const lines: string[] = [];
  const toolCalls: SubjectReads['toolCalls'] = [];
  const toolErrors: SubjectReads['toolErrors'] = [];
  const guests: string[] = [];
  const sources = new Map<string, string>();
  const vmids = [...subject.vmids];

  const read = async <T>(tool: LabTool | undefined, name: string, input: unknown, what: string): Promise<T | undefined> => {
    try {
      if (!tool) throw new Error('this host does not have that read');
      const out = await tool.run(input as never);
      toolCalls.push({ name, ok: true });
      sources.set(name, out.source);
      return out.data as T;
    } catch (err) {
      const error = (err as Error).message.slice(0, 160);
      toolCalls.push({ name, ok: false });
      toolErrors.push({ name, error });
      lines.push(`I could not read ${what}: ${error}`);
      return undefined;
    }
  };

  for (const id of subject.alertIds) {
    const data = await read<{ events?: Post[] }>(tools.getAlert, 'get_alert', { id }, `alert ${id}`);
    // A button tap adds an `answer` line under the same ID: the alert's own text is the one before it.
    const last = data?.events?.filter((e) => e.kind !== 'answer').sort(byTime).at(-1);
    if (!last) continue;
    lines.push(alertLine({ ...last, id }));
    // An alert asked about by ID names its own guest, such as "code-ide-251".
    for (const m of `${(last.monitors ?? []).join(' ')} ${last.detail ?? ''}`.matchAll(/(?:\b(?:lxc|ct|vm|guest)[\s#-]*|[a-z]-)(\d{3})\b/gi)) {
      const vmid = Number(m[1]);
      if (vmids.length < MAX_GUESTS && !vmids.includes(vmid)) vmids.push(vmid);
    }
  }

  const names = new Map<number, string>();
  for (const vmid of vmids) {
    const g = await read<GuestData>(tools.getGuest, 'get_guest', { vmid }, `guest ${vmid}`);
    if (!g) continue;
    if (g.name) names.set(vmid, g.name);
    guests.push(`guest ${vmid}${g.name ? ` ${g.name}` : ''}`);
    const up = g.status === 'running' ? `, up ${age(g.uptimeSec ?? 0)}, memory ${g.memMiB ?? '?'} of ${g.maxMemMiB ?? '?'} MiB, ${g.cpus ?? '?'} CPUs` : '';
    lines.push(`Guest ${vmid}${g.name ? ` (${g.name})` : ''}: ${g.status ?? 'unknown'} on ${g.node ?? 'an unknown node'}${up}.`);
    if (withConfig) lines.push(...Object.entries(g.config ?? {}).map(([k, v]) => `  ${k}: ${String(v).slice(0, 200)}`));
  }

  // A security question that names nothing still gets the latest alerts, to look at.
  if (vmids.length || !subject.alertIds.length) {
    const data = await read<{ events?: Post[] }>(tools.listPosts, 'list_posts', { limit: POSTS_SEARCHED }, 'the recent alerts');
    if (data) {
      const recent = (data.events ?? []).filter((e) => e.kind !== 'answer' && now() - Date.parse(e.ts ?? '') <= ALERT_WINDOW_MS && !subject.alertIds.includes(e.id ?? ''));
      const hits = vmids.length ? recent.filter((e) => vmids.some((v) => mentions(e, v, names.get(v)))) : recent.filter((e) => e.kind === 'down' || SECURITY.test(e.detail ?? ''));
      // The log holds one line per post or edit: the newest line of each ID stands for it. A recovery
      // need not look related itself, so it is picked by ID, not by the filter.
      const ids = new Set(hits.map((e) => e.id));
      const byId = new Map<string | undefined, Post>();
      for (const e of recent.filter((r) => ids.has(r.id)).sort(byTime).reverse()) if (!byId.has(e.id)) byId.set(e.id, e);
      const shown = [...byId.values()].slice(0, MAX_ALERTS);
      // The read is the newest entries of the live log only. Say so when they do not reach back a full day.
      const oldest = Math.min(...(data.events ?? []).map((e) => Date.parse(e.ts ?? '')).filter(Number.isFinite));
      const known = Number.isFinite(oldest);
      const short = !known || oldest > now() - ALERT_WINDOW_MS;
      const bound = !short ? '' : known ? `The log I searched only goes back to ${eastern(new Date(oldest).toISOString())}.` : `I could not tell how far back I searched (${sources.get('list_posts')}).`;
      const about = vmids.length ? ` naming ${vmids.join(', ')}` : ' that look related';
      lines.push(shown.length ? `Alerts${about} in the last 24 hours, newest first:` : `I found no alert${about} in ${short ? 'the entries I searched' : 'the last 24 hours'}. That does not mean nothing happened.`);
      if (bound) lines.push(bound);
      lines.push(...shown.map(alertLine));
    }
  }

  return { lines, toolCalls, toolErrors, guests };
}

/** The whole answer about a guest or an alert, written by code: no model words what the reads show. */
export function subjectAnswer(subject: LabSubject, reads: SubjectReads): string {
  const what = reads.guests.join(', ') || (subject.vmids.length ? `guest ${subject.vmids.join(', ')}` : 'any machine');
  if (!subject.security) return [...reads.lines, `I read only Proxmox's state and the alert log, not inside ${what}.`].join('\n');
  return [NO_VERDICT, ...reads.lines, `Not checked: processes, network connections, logins, files and logs inside ${what}.`].join('\n');
}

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
 * ⚠ NO SECURITY VERDICT, EVER. No tool here looks inside a guest, so a security question gets an
 * answer code writes: what was read, and what was not checked. A model never words it.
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
const GUEST = /\b(?:(?:lxc|ct|vm|guest|container)[\s#-]*|[a-z]+(?:-[a-z]+)*-(?=[12]))(\d{3})\b/gi;
const ALERT_ID = /\bAL-[0-9A-Z]{5}\b/gi;
/** Words that make a question about a named guest a security question. */
const SECURITY = /\b(hack(ed|ing|er|ers)?|breach(ed|es)?|compromised?|intru(ded|der|ders|sion)|attack(ed|er|ers|ing)?|crypto-?min(er|ers|ing)|miners?|mining|malware|suspicious|security|broken into|break-?in)\b/i;
/** With no guest or alert named, only a question plainly about Pedro's own machines counts: "Hackers" is also a film. */
const OWN_LAB_SECURITY = /\b(am i|are we|have i|have we|was i|were we|did (someone|somebody|anyone)|(is|has) (my|the|our) (lab|server|network|box|machine))\b.{0,40}\b(hack|breach|compromis|broke|attack)/i;

export interface LabSubject {
  vmids: number[];
  alertIds: string[];
  security: boolean;
}

/**
 * What the question is about, or null when it is not about a guest, an alert or a break-in. A
 * security follow-up that names nothing ("am I being hacked?") takes the subject of the last
 * earlier question that named one.
 */
export function labSubject(question: string, history: ReadonlyArray<{ role: string; content: string }> = []): LabSubject | null {
  const named = (text: string) => ({
    vmids: [...new Set([...text.matchAll(GUEST)].map((m) => Number(m[1])))].slice(0, MAX_GUESTS),
    alertIds: [...new Set([...text.matchAll(ALERT_ID)].map((m) => m[0].toUpperCase()))].slice(0, MAX_ALERTS),
  });
  let { vmids, alertIds } = named(question);
  if (vmids.length || alertIds.length) return { vmids, alertIds, security: SECURITY.test(question) };
  if (!OWN_LAB_SECURITY.test(question)) return null;
  for (const turn of [...history].reverse()) {
    if (turn.role !== 'user') continue;
    ({ vmids, alertIds } = named(turn.content));
    if (vmids.length || alertIds.length) break;
  }
  return { vmids, alertIds, security: true };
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

function alertLine(e: Post): string {
  return `• ${eastern(e.ts)} ${e.id ?? ''} (${e.kind ?? 'post'}): ${oneLine(e.detail || (e.monitors ?? []).join(', '))}`;
}

function mentions(e: Post, vmid: number, name: string | undefined): boolean {
  const text = `${(e.monitors ?? []).join(' ')} ${e.detail ?? ''}`.toLowerCase();
  if (name && text.includes(name.toLowerCase())) return true;
  return new RegExp(`(\\b(lxc|ct|vm|guest|container)[\\s#-]*|\\.)${vmid}\\b`).test(text);
}

/** Reads the named alerts, the named guests and the recent posts that mention them. A failed read is a line, never a gap. */
export async function readSubject(subject: LabSubject, tools: LabReadTools, now: () => number = Date.now): Promise<SubjectReads> {
  const lines: string[] = [];
  const toolCalls: SubjectReads['toolCalls'] = [];
  const toolErrors: SubjectReads['toolErrors'] = [];
  const guests: string[] = [];
  const vmids = [...subject.vmids];

  const read = async <T>(tool: LabTool | undefined, name: string, input: unknown, what: string): Promise<T | undefined> => {
    try {
      if (!tool) throw new Error('this host does not have that read');
      const out = await tool.run(input as never);
      toolCalls.push({ name, ok: true });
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
    const last = data?.events?.at(-1);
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
  }

  // A security question that names nothing still gets the latest alerts, to look at.
  if (vmids.length || !subject.alertIds.length) {
    const data = await read<{ events?: Post[] }>(tools.listPosts, 'list_posts', { limit: POSTS_SEARCHED }, 'the recent alerts');
    if (data) {
      const recent = (data.events ?? []).filter((e) => e.kind !== 'answer' && now() - Date.parse(e.ts ?? '') <= ALERT_WINDOW_MS && !subject.alertIds.includes(e.id ?? ''));
      const hits = vmids.length ? recent.filter((e) => vmids.some((v) => mentions(e, v, names.get(v)))) : recent.filter((e) => e.kind === 'down' || SECURITY.test(e.detail ?? ''));
      // The log holds one line per post or edit: the newest line of each ID stands for it.
      const shown = [...new Map(hits.reverse().map((e) => [e.id, e])).values()].reverse().slice(0, MAX_ALERTS);
      const about = vmids.length ? ` naming ${vmids.join(', ')}` : ' that look related';
      lines.push(shown.length ? `Alerts${about} in the last 24 hours, newest first:` : `I found no alert${about} in the last 24 hours. That does not mean nothing happened.`);
      lines.push(...shown.map(alertLine));
    }
  }

  return { lines, toolCalls, toolErrors, guests };
}

/** The whole answer to a security question, written by code. */
export function securityAnswer(subject: LabSubject, reads: SubjectReads): string {
  const what = reads.guests.join(', ') || (subject.vmids.length ? `guest ${subject.vmids.join(', ')}` : 'any machine');
  return [NO_VERDICT, ...reads.lines, `Not checked: processes, network connections, logins, files and logs inside ${what}.`].join('\n');
}

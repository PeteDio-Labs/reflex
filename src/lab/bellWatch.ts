/**
 * The bell watch (CHG-0015). Every few minutes lab-agent reads the newest bus entries and, for each one addressed
 * to `chat-NNNN`, asks Reflex to ring that chat (POST /v1/bell). Reflex holds the GitHub App and dedupes by bus id,
 * so a repeat here costs one call and rings nothing.
 *
 * ⚠ NOTHING FROM THE JOURNAL LEAVES: the call carries a chat number and a bus id that passed the bus field rule.
 * ⚠ `ack` ENTRIES NEVER RING. A chat that acknowledges would otherwise ring the sender back.
 * ⚠ A FAILED READ OR RING THROWS. The run line says how many entries it read and how many it rang.
 */
import {
  readEntries,
  type Entry,
  type HippocampusConfig,
} from "./tools/hippocampus.js";
import { parseBus } from "./tools/busInbox.js";
import { BUS_ID } from "../bell/ring.js";

const TO_CHAT = /^chat-(\d{4})$/;
export const WINDOW_MINUTES = 60;
const MAX_PAGES = 6;

export interface BellWatchConfig {
  hippocampus: HippocampusConfig;
  /** Reflex's /v1/notify URL. The bell route sits beside it. */
  notifyUrl: string;
  notifyToken: string;
  fetch?: typeof fetch;
  now?: () => number;
}

export interface BellWatchOutcome {
  read: number;
  forChats: number;
  rung: number;
  repeat: number;
  noPr: number;
  line: string;
}

export function bellUrlFrom(notifyUrl: string): string {
  if (!/\/v1\/notify\/?$/.test(notifyUrl))
    throw new Error(
      "LAB_NOTIFY_URL must end in /v1/notify so the bell can find /v1/bell",
    );
  return notifyUrl.replace(/\/v1\/notify\/?$/, "/v1/bell");
}

export async function runBellWatch(
  cfg: BellWatchConfig,
  done: Set<string>,
): Promise<BellWatchOutcome> {
  const now = (cfg.now ?? Date.now)();
  const since = new Date(now - WINDOW_MINUTES * 60_000).toISOString();
  // Newest first. Page back while the service says there is more, and refuse a window it cannot finish.
  const entries: Entry[] = [];
  let before: string | undefined;
  for (let page = 0; ; page++) {
    if (page >= MAX_PAGES)
      throw new Error(
        `more than ${MAX_PAGES * 50} bus entries in ${WINDOW_MINUTES} minutes: the bell would miss some`,
      );
    const r = await readEntries(cfg.hippocampus, 50, {
      tag: "bus",
      since,
      ...(before ? { before } : {}),
    });
    entries.push(...r.entries);
    const oldest = r.entries[r.entries.length - 1];
    if (!r.more || !oldest) break;
    before = oldest.id;
  }
  const doFetch = cfg.fetch ?? fetch;
  const url = bellUrlFrom(cfg.notifyUrl);
  let forChats = 0;
  let rung = 0;
  let repeat = 0;
  let noPr = 0;
  const failed: string[] = [];
  for (const e of entries) {
    const msg = parseBus(e);
    if (!msg || msg.kind === "ack") continue;
    const m = TO_CHAT.exec(msg.to);
    if (!m || !BUS_ID.test(msg.id)) continue;
    forChats++;
    const key = `${m[1]}:${msg.id}`;
    if (done.has(key)) continue;
    try {
      const res = await doFetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${cfg.notifyToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ chat: m[1], id: msg.id }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok)
        throw new Error(
          `the bell for chat ${m[1]} answered HTTP ${res.status}`,
        );
      const out = (await res.json()) as { outcome?: string };
      if (out.outcome === "rung") rung++;
      else if (out.outcome === "repeat") repeat++;
      else if (out.outcome === "no-pr") noPr++;
      else
        throw new Error(
          `the bell for chat ${m[1]} answered an outcome this watch does not know`,
        );
      // A chat with no registered PR is tried again next run: it may register one.
      if (out.outcome !== "no-pr") done.add(key);
    } catch (err) {
      failed.push(`chat ${m[1]}: ${(err as Error).message}`);
    }
  }
  if (failed.length > 0)
    throw new Error(
      `${failed.length} of ${forChats} rings failed (read ${entries.length}, ${rung} rung): ${failed.slice(0, 3).join("; ")}`,
    );
  return {
    read: entries.length,
    forChats,
    rung,
    repeat,
    noPr,
    line: `read ${entries.length} bus entries, ${forChats} for chats, ${rung} rung, ${repeat} already rung, ${noPr} with no registered PR`,
  };
}

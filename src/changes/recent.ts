/**
 * The last few changes for an alert (PET-1093): a Loki read, cached for a minute, that never blocks
 * or fails the alert. An unreadable feed returns an empty string, and the DM goes out without the line.
 */
import { describeChange, newestChanges, type ChangeEvent } from './parse.js';

type Fetch = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

export interface RecentChanges {
  /** The cached text, "" when none is held. Synchronous, so a render never waits. */
  get(): string;
  /** Read Loki now when the cache is older than a minute. Never throws. */
  refresh(): Promise<void>;
}

const WINDOW_DAYS = 14;
const TTL_MS = 60_000;

export function recentChanges(lokiUrl: string, count = 3, log: (m: string) => void = () => {}, fetchFn: Fetch = fetch as unknown as Fetch, now: () => number = Date.now): RecentChanges {
  let held: ChangeEvent[] = [];
  let readAt = 0;
  return {
    // Ages are worked out when the text is used, so a list held through an outage never shows a stale "2h ago".
    get: () => held.map((e) => describeChange(e, now())).join('\n'),
    async refresh() {
      if (!lokiUrl || now() - readAt < TTL_MS) return;
      readAt = now();
      try {
        const end = now();
        const qs = new URLSearchParams({
          query: '{job="events", source="change-feed"}',
          start: `${end - WINDOW_DAYS * 86_400_000}000000`,
          end: `${end}000000`,
          limit: '1000',
          direction: 'backward',
        });
        const res = await fetchFn(`${lokiUrl.replace(/\/$/, '')}/loki/api/v1/query_range?${qs}`, { signal: AbortSignal.timeout(3000) });
        if (!res.ok) throw new Error('Loki answered an error');
        const body = (await res.json()) as { data?: { result?: { values?: [string, string][] }[] } };
        const rows = (body.data?.result ?? []).flatMap((s) => (s.values ?? []).map((v) => [String(v[0]), String(v[1])] as const));
        if (rows.length >= 1000) log('[changes] the read hit its 1000-line limit, so the newest change may be missing');
        // Oldest push first, so a later forged line cannot shadow a real event with the same ID.
        const lines = rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map((r) => r[1]);
        const { events, skipped } = newestChanges(lines, count, undefined, end);
        if (events.length === 0 && skipped > 0) log(`[changes] read ${skipped} line(s), none a change event`);
        held = events;
      } catch (err) {
        // Keep the older text: a stale list beats none during an outage, and the alert must go out either way.
        log(`[changes] read failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}

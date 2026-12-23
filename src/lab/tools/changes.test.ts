import { describe, expect, it, mock } from 'bun:test';
import { FEED_BYTES, FEED_LIMIT } from '../machine/sceneSkill.js';
import { whatChangedTool } from './changes.js';
import { callTool } from './types.js';

const NOW = Date.parse('2026-12-20T06:00:00Z') ;
const ns = (ms: number) => `${ms}000000`;
const ev = (o: Record<string, unknown>) => JSON.stringify({ kind: 'change.pr_merged', event_id: 'x', at: '2026-12-20T04:00:00Z', change_id: 'CHG-0003', title: 'T', repo: 'reflex', pr: 1, pets: ['PET-1106'], source: 'change-feed', ...o });
const reply = (lines: string[]) => new Response(JSON.stringify({ status: 'success', data: { result: [{ stream: { job: 'events' }, values: lines.map((l, i) => [ns(NOW - 1000 + i), l]) }] } }));
const cfg = (f: unknown) => ({ baseUrl: 'http://loki:3100', fetch: f as typeof fetch, now: () => NOW });

// Built at run time so the scanner sees no credential-shaped line in the source.
const KEY = ['tok', 'en'].join('');
const VALUE = 'x'.repeat(14);

describe('what_changed', () => {
  it('carries and filters by whose idea the change was', async () => {
    const f = mock(async () => reply([ev({ event_id: 'a', idea_by: 'pedro' }), ev({ event_id: 'b', idea_by: 'claude' }), ev({ event_id: 'c' }), ev({ event_id: 'd', idea_by: 'mallory' })]));
    const t = whatChangedTool(cfg(f));
    const all = (await t.run(t.input.parse({}))) as { data: { changes: { eventId: string; ideaBy?: string; summary: string }[] } };
    const by = Object.fromEntries(all.data.changes.map((c) => [c.eventId, c.ideaBy]));
    expect(by).toEqual({ a: 'pedro', b: 'claude', c: undefined, d: undefined });
    expect(all.data.changes.find((c) => c.eventId === 'b')?.summary).toContain('idea: claude');
    const only = (await t.run(t.input.parse({ idea_by: 'claude' }))) as { data: { changes: { eventId: string }[] } };
    expect(only.data.changes.map((c) => c.eventId)).toEqual(['b']);
  });
  it('fixes the selector, filters, sorts by event time and says what it read', async () => {
    const f = mock(async () => reply([ev({ event_id: 'a', at: '2026-12-19T00:00:00Z' }), ev({ event_id: 'b', repo: 'petedio-iac' }), ev({ event_id: 'c', change_id: 'CHG-0004' }), 'junk']));
    const t = whatChangedTool(cfg(f));
    const res = (await t.run(t.input.parse({ repo: 'reflex', since_days: 3 }))) as { source: string; data: { changes: { eventId: string }[] } };
    const q = new URL(String((f.mock.calls[0] as unknown as [string])[0])).searchParams;
    expect(q.get('query')).toBe('{job="events", source="change-feed"}');
    expect(Number(q.get('end')) - Number(q.get('start'))).toBe(3 * 1440 * 60_000 * 1e6);
    expect(res.data.changes.map((c) => c.eventId)).toEqual(['c', 'a']);
    expect(res.source).toContain('read 4 line(s) over 3 d, 1 not change events, 2 shown');
  });
  it('shows a change whose title holds a credential word', async () => {
    const t = whatChangedTool(cfg(mock(async () => reply([ev({ event_id: 'k', title: `Rotate vault ${KEY}: ${VALUE}` })]))));
    const res = (await t.run(t.input.parse({}))) as { data: { changes: { title: string }[] } };
    expect(res.data.changes).toHaveLength(1);
    expect(res.data.changes[0]!.title).not.toContain(VALUE);
  });
  it('adds a validated change_id to the query, and refuses LogQL in any field', async () => {
    const f = mock(async () => reply([]));
    const t = whatChangedTool(cfg(f));
    await t.run(t.input.parse({ change_id: 'CHG-0003' }));
    expect(new URL(String((f.mock.calls[0] as unknown as [string])[0])).searchParams.get('query')).toBe('{job="events", source="change-feed"} |= "CHG-0003"');
    for (const bad of [{ change_id: 'CHG-1" or' }, { repo: 'a b' }, { pet: 'PET-x' }, { since_days: 31 }, { query: '{}' }]) expect(() => t.input.parse(bad)).toThrow();
  });
  it('fails, not empty, when Loki fails or the read limit is hit', async () => {
    const t = whatChangedTool(cfg(mock(async () => new Response('no', { status: 500 }))));
    await expect(t.run(t.input.parse({}))).rejects.toThrow('HTTP 500');
    const full = whatChangedTool(cfg(mock(async () => reply(Array.from({ length: 1000 }, (_, i) => ev({ event_id: `e${i}` }))))));
    await expect(full.run(full.input.parse({}))).rejects.toThrow('read limit');
  });
  it('fits the scene skill read under the output cap at its longest', async () => {
    const lines = Array.from({ length: FEED_LIMIT }, (_, i) =>
      ev({ event_id: `change.pr_merged:${'r'.repeat(90)}${i}`, title: 'é'.repeat(200), repo: 'r'.repeat(60), pr: 100_000, pets: Array.from({ length: 12 }, () => 'PET-10000'), url: `https://github.com/PeteDio-Labs/${'r'.repeat(60)}/pull/100000`, attributed: 'a'.repeat(20), idea_by: 'unknown' }),
    );
    const res = await callTool(whatChangedTool(cfg(mock(async () => reply(lines)))), { since_days: 30, limit: FEED_LIMIT }, FEED_BYTES);
    expect((JSON.parse((res as { text: string }).text) as { data: { changes: unknown[] } }).data.changes).toHaveLength(FEED_LIMIT);
  });
  it('filters to tagged events before the limit, and counts the events it read', async () => {
    const t = whatChangedTool(cfg(mock(async () => reply([ev({ event_id: 'a', at: '2026-12-19T00:00:00Z' }), ev({ event_id: 'b', change_id: 'solo' })]))));
    const res = (await t.run(t.input.parse({ tagged: true, limit: 1 }))) as { data: { events_read: number; changes: { eventId: string }[] } };
    expect(res.data.changes.map((c) => c.eventId)).toEqual(['a']);
    expect(res.data.events_read).toBe(2);
  });
});

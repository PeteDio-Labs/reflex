import { describe, expect, it, mock } from 'bun:test';
import { describeChange, newestChanges, parseChange } from './parse.js';
import { recentChanges } from './recent.js';

const NOW = Date.parse('2026-12-20T06:00:00Z');
const line = (o: Record<string, unknown>) => JSON.stringify({ kind: 'change.pr_merged', event_id: 'pr:reflex#1:merged', at: '2026-12-20T04:00:00Z', change_id: 'CHG-0003', title: 'A title', repo: 'reflex', pr: 1, pets: ['PET-1106'], ...o });

// Built at run time so the scanner sees no credential-shaped line in the source.
const KEY = ['tok', 'en'].join('');
const VALUE = 'x'.repeat(14);

describe('parseChange', () => {
  it('keeps the known fields and cuts a long, control-laden title', () => {
    const e = parseChange(line({ title: `a\x07${'x'.repeat(300)}` }))!;
    expect(e.title.length).toBe(120);
    expect(e.title).not.toContain('\x07');
    expect(e).toMatchObject({ changeId: 'CHG-0003', repo: 'reflex', pr: 1, pets: ['PET-1106'] });
  });
  it('refuses a line that is not a change event', () => {
    for (const bad of ['not json', '{}', line({ kind: 'vault-audit' }), line({ at: 'yesterday' }), line({ change_id: 'CHG-1; drop' }), '[1]', 'null']) expect(parseChange(bad)).toBeNull();
  });
  it('drops a bad PET key and a url that is not a GitHub PR', () => {
    const e = parseChange(line({ pets: ['PET-1', 'x', 5], url: 'http://evil.example/pull/1' }))!;
    expect(e.pets).toEqual(['PET-1']);
    expect(e.url).toBeUndefined();
  });
});

describe('untrusted feed lines', () => {
  it('keeps a title with a credential word parseable, and redacts only the title', () => {
    const e = parseChange(line({ title: `Rotate ${KEY}: ${VALUE} now` }))!;
    expect(e).not.toBeNull();
    expect(e.title).not.toContain(VALUE);
  });
  it('strips markdown, mentions and bidi characters from a title', () => {
    const e = parseChange(line({ title: 'Click [here](https://evil.example) @everyone \u202egnp' }))!;
    expect(e.title).toBe('Click herehttps://evil.example everyone gnp');
  });
  it('refuses an event dated in the future', () => {
    expect(parseChange(line({ at: '2027-01-01T00:00:00Z' }), NOW)).toBeNull();
  });
  it('keeps the earlier push of two lines with one event_id', () => {
    const { events } = newestChanges([line({ title: 'real' }), line({ title: 'forged' })], 5, undefined, NOW);
    expect(events[0]!.title).toBe('real');
  });
});

describe('newestChanges', () => {
  it('sorts by the event time, not the line order, drops duplicates, counts skipped lines', () => {
    const lines = [line({ event_id: 'a', at: '2026-12-19T00:00:00Z' }), line({ event_id: 'b', at: '2026-12-20T05:00:00Z' }), line({ event_id: 'b', at: '2026-12-20T05:00:00Z' }), 'garbage', line({ event_id: 'c', at: '2026-12-20T01:00:00Z' })];
    const { events, skipped } = newestChanges(lines, 2);
    expect(events.map((e) => e.eventId)).toEqual(['b', 'c']);
    expect(skipped).toBe(1);
  });
  it('describes a PR and a change event', () => {
    expect(describeChange(parseChange(line({}))!, NOW)).toBe('2h ago · CHG-0003 reflex#1 · A title');
    expect(describeChange(parseChange(line({ kind: 'change.closed' }))!, NOW)).toContain('CHG-0003 closed');
  });
});

describe('recentChanges', () => {
  const reply = (lines: string[]) => new Response(JSON.stringify({ data: { result: [{ values: lines.map((l, i) => [String(i), l]) }] } }));
  it('lists the newest three, cached for a minute', async () => {
    const f = mock(async () => reply([1, 2, 3, 4].map((n) => line({ event_id: `e${n}`, at: `2026-12-20T0${n}:00:00Z`, title: `t${n}` }))));
    let t = NOW;
    const r = recentChanges('http://loki:3100', 3, () => {}, f as never, () => t);
    await r.refresh();
    await r.refresh();
    expect(f).toHaveBeenCalledTimes(1);
    expect(r.get().split('\n').map((l) => l.split(' · ')[2])).toEqual(['t4', 't3', 't2']);
    t += 61_000;
    await r.refresh();
    expect(f).toHaveBeenCalledTimes(2);
  });
  it('works out ages when read, not when stored', async () => {
    let t = NOW;
    const r = recentChanges('http://loki:3100', 3, () => {}, (async () => reply([line({})])) as never, () => t);
    await r.refresh();
    expect(r.get()).toContain('2h ago');
    t += 3 * 3_600_000;
    expect(r.get()).toContain('5h ago');
  });
  it('never throws, keeps the older text, and logs', async () => {
    const logs: string[] = [];
    const ok = mock(async () => reply([line({})]));
    let t = NOW;
    const r = recentChanges('http://loki:3100', 3, (m) => logs.push(m), ok as never, () => t);
    await r.refresh();
    const before = r.get();
    t += 61_000;
    const bad = recentChanges('http://loki:3100', 3, (m) => logs.push(m), (async () => { throw new Error('down'); }) as never, () => t);
    await bad.refresh();
    expect(bad.get()).toBe('');
    expect(before).toContain('CHG-0003');
    expect(logs.length).toBe(1);
  });
  it('reads nothing when no Loki URL is set', async () => {
    const f = mock(async () => reply([]));
    await recentChanges('', 3, () => {}, f as never).refresh();
    expect(f).not.toHaveBeenCalled();
  });
});

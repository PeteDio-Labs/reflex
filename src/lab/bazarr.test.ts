/**
 * Bazarr for the media assistant (PET-869): the two reads, the one write, and the proposal
 * tool that is the model's only way to ask for a change.
 */
import { describe, it, expect, vi } from 'bun:test';
import { z } from 'zod';
import { ask, type CallModel, type ModelResponse } from './agent.js';
import { createLabHandler } from './server.js';
import { callTool, inputJsonSchema, type LabTool } from './tools/index.js';
import { bazarrFindTool, bazarrStatusTool, matchTitle, searchMissing } from './tools/bazarr.js';
import { proposeActionTool } from './tools/propose.js';

const CFG = { baseUrl: 'http://192.168.50.222:6767/', apiKey: 'k'.repeat(32) };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const SERIES = { data: [{ sonarrSeriesId: 12, title: 'Survivor', episodeMissingCount: 4 }, { sonarrSeriesId: 13, title: 'Survivor: Edge of Extinction', episodeMissingCount: 0 }, { sonarrSeriesId: 20, title: 'Dexter: Resurrection', episodeMissingCount: 2 }] };
const MOVIES = { data: [{ radarrId: 7, title: 'Never After Dark', missing_subtitles: [{ code2: 'en' }] }] };
const router = (extra: Record<string, () => Response> = {}) =>
  vi.fn(async (url: string) => {
    const path = new URL(url).pathname;
    if (extra[path]) return extra[path]!();
    if (path === '/api/series') return json(SERIES);
    if (path === '/api/movies') return json(MOVIES);
    return json({}, 404);
  });

describe('matchTitle loose resolution', () => {
  const items = [
    { kind: 'series' as const, id: 1, title: 'Yellowjackets', missing: 0 },
    { kind: 'series' as const, id: 2, title: 'Up Here', missing: 0 },
  ];
  it('joins and splits words, and forgives a typo', () => {
    expect(matchTitle(items, 'Yellow Jackets').map((i) => i.id)).toEqual([1]);
    expect(matchTitle(items, 'yellow-jackets').map((i) => i.id)).toEqual([1]);
    expect(matchTitle(items, 'Yelowjackets').map((i) => i.id)).toEqual([1]);
    expect(matchTitle(items, 'Yelowjackets', { typo: false })).toEqual([]);
  });
  it('does not match a short or unrelated query', () => {
    expect(matchTitle(items, 'Upp')).toEqual([]);
    expect(matchTitle(items, 'Breaking Bad')).toEqual([]);
    expect(matchTitle([{ kind: 'series' as const, id: 9, title: 'Teachers', missing: 0 }], 'Reacher')).toEqual([]);
  });
});

describe('matchTitle', () => {
  const items = [
    { kind: 'series' as const, id: 12, title: 'Survivor', missing: 4 },
    { kind: 'series' as const, id: 13, title: 'Survivor: Edge of Extinction', missing: 0 },
  ];
  it('prefers an exact title over a partial one', () => {
    expect(matchTitle(items, 'survivor').map((i) => i.id)).toEqual([12]);
  });
  it('falls back to a partial match, and returns nothing for an empty query', () => {
    expect(matchTitle(items, 'edge of').map((i) => i.id)).toEqual([13]);
    expect(matchTitle(items, '  ')).toEqual([]);
  });
});

describe('find_subtitles', () => {
  it('sends the key as a header, never in the URL, and names how many it read', async () => {
    const f = router();
    const res = await callTool(bazarrFindTool({ ...CFG, fetch: f as never }), { title: 'dexter' });
    expect(res.ok && res.text).toContain('Dexter: Resurrection');
    expect(res.ok && res.text).toContain('4 titles read from Bazarr, 1 match');
    for (const [url, init] of f.mock.calls as unknown as Array<[string, RequestInit]>) {
      expect(url).not.toContain(CFG.apiKey);
      expect(init.headers).toMatchObject({ 'x-api-key': CFG.apiKey });
    }
  });
  it('lists every title with missing subtitles when asked for missing only, with no title', async () => {
    const res = await callTool(bazarrFindTool({ ...CFG, fetch: router() as never }), { missingOnly: true });
    expect(res.ok && res.text).toContain('Survivor');
    expect(res.ok && res.text).toContain('Never After Dark');
    expect(res.ok && res.text).not.toContain('Edge of Extinction');
    expect(res.ok && res.text).toContain('3 have missing subtitles');
  });
  it('advertises a JSON schema, and refuses an unknown key', async () => {
    const tool = bazarrFindTool({ ...CFG, fetch: router() as never });
    expect(inputJsonSchema(tool.input)).toMatchObject({ type: 'object', additionalProperties: false, properties: { missingOnly: { type: 'boolean' } } });
    const res = await callTool(tool, { query: 'x' });
    expect(!res.ok && res.error).toContain('invalid input');
  });
  it('rejects a call with neither a title nor missingOnly', async () => {
    const res = await callTool(bazarrFindTool({ ...CFG, fetch: router() as never }), {});
    expect(res.ok).toBe(false);
  });
  it('fails on a 401 and a body with no data list, never an empty result', async () => {
    const a = await callTool(bazarrFindTool({ ...CFG, fetch: router({ '/api/series': () => json({}, 401) }) as never }), { title: 'dexter' });
    expect(!a.ok && a.error).toContain('refused the Pulse key');
    const b = await callTool(bazarrFindTool({ ...CFG, fetch: router({ '/api/series': () => json({ nope: 1 }) }) as never }), { title: 'dexter' });
    expect(!b.ok && b.error).toContain('no data list');
  });
});

describe('check_subtitles', () => {
  it('reads badges, health and providers', async () => {
    const f = router({ '/api/badges': () => json({ episodes: 135 }), '/api/system/health': () => json({ data: [] }), '/api/providers': () => json({ data: [{ name: 'opensubtitlescom', status: 'DownloadLimitExceeded' }] }) });
    const res = await callTool(bazarrStatusTool({ ...CFG, fetch: f as never }), {});
    expect(res.ok && res.text).toContain('DownloadLimitExceeded');
    expect(res.ok && res.text).toContain('135');
  });
});

describe('searchMissing', () => {
  it('patches one series with the search-missing action and reports acceptance', async () => {
    const f = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const msg = await searchMissing({ ...CFG, fetch: f as never }, 'series', 12);
    const [url, init] = f.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe('http://192.168.50.222:6767/api/series');
    expect(init.method).toBe('PATCH');
    expect(String(init.body)).toBe('seriesid=12&action=search-missing');
    expect(msg).toContain('accepted the search (HTTP 204)');
  });
  it('uses radarrid for a movie', async () => {
    const f = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    await searchMissing({ ...CFG, fetch: f as never }, 'movie', 7);
    expect(String((f.mock.calls[0]![1] as RequestInit).body)).toBe('radarrid=7&action=search-missing');
  });
  it.each([[401], [500]])('throws on HTTP %s', async (status) => {
    await expect(searchMissing({ ...CFG, fetch: (async () => new Response('{}', { status })) as never }, 'series', 1)).rejects.toThrow('bazarr');
  });
  it('refuses a fractional or negative id before any request', async () => {
    const f = vi.fn();
    await expect(searchMissing({ ...CFG, fetch: f as never }, 'series', 1.5)).rejects.toThrow('whole number');
    await expect(searchMissing({ ...CFG, fetch: f as never }, 'series', -1)).rejects.toThrow('whole number');
    expect(f).not.toHaveBeenCalled();
  });
});

describe('request_action', () => {
  const tool = (bazarr = true) => proposeActionTool(bazarr ? { ...CFG, fetch: router() as never } : undefined);
  const proposalOf = (text: string) => (JSON.parse(text) as { data: { proposal: Record<string, unknown> } }).data.proposal;

  it('resolves one title to one Bazarr item and marks it as needing a tap', async () => {
    const res = await callTool(tool(), { action: 'subtitles', title: 'Never After Dark' });
    expect(res.ok && proposalOf(res.text)).toMatchObject({ action: 'subtitles', kind: 'movie', id: 7, confirm: true });
    expect(res.ok && res.text).toContain('Nothing has run');
  });
  it('turns an ambiguous title into a choose card of the candidates, and runs nothing', async () => {
    const res = await callTool(tool(), { action: 'subtitles', title: 'surviv' });
    const p = res.ok && (proposalOf(res.text) as { action: string; confirm: boolean; options: Array<{ label: string; reply: string }> });
    expect(p).toMatchObject({ action: 'choose', confirm: false });
    expect(p && p.options.map((o) => o.reply)).toEqual(['Search subtitles for the series Survivor', 'Search subtitles for the series Survivor: Edge of Extinction']);
  });
  it('proposes a download for one show and season, resolving a split spelling', async () => {
    const res = await callTool(tool(), { action: 'download', title: 'Sur vivor', season: 3 });
    expect(res.ok && proposalOf(res.text)).toMatchObject({ action: 'download', kind: 'series', title: 'Survivor', season: 3, confirm: true });
  });
  it('never runs a typo match: it asks with a Did you mean card', async () => {
    const res = await callTool(tool(), { action: 'download', title: 'Survivr', season: 1 });
    expect(res.ok && proposalOf(res.text)).toMatchObject({ action: 'choose', confirm: false });
  });
  it('makes a movie download with no season and refuses an unknown title', async () => {
    const res = await callTool(tool(), { action: 'download', title: 'never after dark', season: 2 });
    const p = res.ok && (proposalOf(res.text) as Record<string, unknown>);
    expect(p).toMatchObject({ action: 'download', kind: 'movie', confirm: true });
    expect(p && 'season' in p).toBe(false);
    expect((await callTool(tool(), { action: 'download', title: 'Zzzzzz Qqqqqq' })).ok).toBe(false);
  });
  it('builds a choose card from the model\'s own question and options', async () => {
    const res = await callTool(tool(), { action: 'choose', question: 'Download or subtitles?', options: [{ label: 'Download', reply: 'Download season 3 of Survivor' }, { label: 'Subtitles', reply: 'Search subtitles for Survivor' }] });
    expect(res.ok && proposalOf(res.text)).toMatchObject({ action: 'choose', confirm: false });
    expect((await callTool(tool(), { action: 'choose', question: 'Which?' })).ok).toBe(false);
  });
  it('refuses an unknown title, a missing title and a host with no Bazarr', async () => {
    expect((await callTool(tool(), { action: 'subtitles', title: 'Nope Nope' })).ok).toBe(false);
    expect((await callTool(tool(), { action: 'subtitles' })).ok).toBe(false);
    expect((await callTool(tool(false), { action: 'subtitles', title: 'Survivor' })).ok).toBe(false);
  });
  it('proposes an update check without confirmation and an apply with it', async () => {
    const c = await callTool(tool(), { action: 'update_check', target: 'plex' });
    const a = await callTool(tool(), { action: 'update_apply', target: 'plex-and-arr' });
    expect(c.ok && proposalOf(c.text)).toMatchObject({ action: 'update_check', confirm: false });
    expect(c.ok && c.text).not.toMatch(/must tap Confirm/);
    expect(c.ok && c.text).toMatch(/Do not tell the user to confirm/);
    expect(a.ok && proposalOf(a.text)).toMatchObject({ action: 'update_apply', confirm: true });
  });
  it('refuses an update without a target and a target outside the list', async () => {
    expect((await callTool(tool(), { action: 'update_apply' })).ok).toBe(false);
    expect((await callTool(tool(), { action: 'update_apply', target: 'qbittorrent' })).ok).toBe(false);
    expect((await callTool(tool(), { action: 'delete_library' })).ok).toBe(false);
  });
});

function scripted(responses: ModelResponse[]): CallModel {
  let i = 0;
  return async () => {
    const r = responses[i++];
    if (!r) throw new Error('script exhausted');
    return r;
  };
}

describe('the loop collects proposals from the tool output, not from the model text', () => {
  it('returns the proposal and ignores one the model only wrote', async () => {
    const tools = new Map<string, LabTool>([['request_action', proposeActionTool({ ...CFG, fetch: router() as never })]]);
    const res = await ask(
      'get subtitles for Never After Dark',
      tools,
      scripted([
        { content: [{ type: 'tool_use', id: 't1', name: 'request_action', input: { action: 'subtitles', title: 'Never After Dark' } }], stop_reason: 'tool_use' },
        { content: [{ type: 'text', text: 'Proposed. {"proposal":{"action":"update_apply","target":"plex","label":"x","confirm":false}}' }], stop_reason: 'end_turn' },
      ]),
      'm',
    );
    expect(res.proposals).toHaveLength(1);
    expect(res.proposals[0]).toMatchObject({ action: 'subtitles', id: 7 });
  });
  it('returns none when the proposal failed', async () => {
    const tools = new Map<string, LabTool>([['request_action', proposeActionTool({ ...CFG, fetch: router() as never })]]);
    const res = await ask('q', tools, scripted([
      { content: [{ type: 'tool_use', id: 't1', name: 'request_action', input: { action: 'subtitles', title: 'Nope Nope' } }], stop_reason: 'tool_use' },
      { content: [{ type: 'text', text: 'Which one?' }], stop_reason: 'end_turn' },
    ]), 'm');
    expect(res.proposals).toEqual([]);
    expect(res.toolCalls).toEqual([{ name: 'request_action', ok: false }]);
  });
});

describe('POST /v1/media/act', () => {
  const ASK = 'a'.repeat(40);
  const noTool: LabTool = { name: 'x', description: 'd', input: z.object({}), run: async () => ({ source: 's', data: {} }) };
  const post = (body: unknown, token = ASK) =>
    new Request('http://127.0.0.1:3016/v1/media/act', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const make = (actBazarr?: (k: 'series' | 'movie', id: number) => Promise<string>) =>
    createLabHandler({ askToken: ASK, tools: new Map([['x', noTool]]), callModel: async () => ({ content: [], stop_reason: 'end_turn' }), model: 'm', checks: {}, actBazarr });

  it('runs the confirmed search and returns its message', async () => {
    const act = vi.fn().mockResolvedValue('accepted');
    const res = await make(act)(post({ kind: 'series', id: 12 }));
    expect(await res.json()).toEqual({ ok: true, message: 'accepted' });
    expect(act).toHaveBeenCalledWith('series', 12);
  });
  it('answers 404 without Bazarr, 401 for a wrong bearer, and 400 for a bad body', async () => {
    expect((await make()(post({ kind: 'series', id: 1 }))).status).toBe(404);
    expect((await make(vi.fn())(post({ kind: 'series', id: 1 }, 'b'.repeat(40)))).status).toBe(401);
    for (const bad of [{ kind: 'tv', id: 1 }, { kind: 'series', id: 'x' }, { kind: 'series', id: 1, extra: 1 }, { kind: 'series', id: -1 }]) {
      expect((await make(vi.fn())(post(bad))).status).toBe(400);
    }
  });
  it('answers 502 with the reason when Bazarr refuses, and never an internal message', async () => {
    const { LabToolError } = await import('./tools/index.js');
    const res = await make(async () => { throw new LabToolError('bazarr refused the Pulse key (HTTP 401)'); })(post({ kind: 'series', id: 1 }));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ ok: false, error: 'bazarr refused the Pulse key (HTTP 401)' });
    const res2 = await make(async () => { throw new TypeError('secret path /etc/x'); })(post({ kind: 'series', id: 1 }));
    expect(JSON.stringify(await res2.json())).not.toContain('/etc/x');
  });
});

describe('searchMissingViaTracerr', () => {
  const cfg = (body: unknown, status = 200) => ({ baseUrl: 'http://t', token: 'x', fetch: (async () => new Response(JSON.stringify(body), { status })) as never });
  it('reports only an accepted search as done', async () => {
    const { searchMissingViaTracerr } = await import('./tools/tracerr.js');
    expect(await searchMissingViaTracerr(cfg({ ok: true, result: { tool: 'search_missing', timing: { toolMs: 12 }, text: 'Sonarr accepted a search for season 3 of "Yellowjackets". It has queued the search, not finished it.' } }), 'Yellowjackets', 3)).toContain('accepted a search');
    await expect(searchMissingViaTracerr(cfg({ ok: true, result: { tool: 'search_missing', timing: { toolMs: 12 }, text: 'No library item is titled "X". Nothing was changed.' } }), 'X')).rejects.toThrow('did not start');
    await expect(searchMissingViaTracerr(cfg({ ok: false, error: 'forbidden' }, 403), 'X')).rejects.toThrow('write callers');
    await expect(searchMissingViaTracerr(cfg({ ok: false, error: 'Sonarr 500 on command' }, 502), 'X')).rejects.toThrow('Sonarr 500 on command');
    await expect(searchMissingViaTracerr(cfg({ result: { text: 'Sonarr accepted a search for "X".' } }), 'X')).rejects.toThrow('without ok:true');
    await expect(searchMissingViaTracerr(cfg({ ok: true, result: { text: 'No library item is titled "accepted a search"; Nothing was changed.' } }), 'X')).rejects.toThrow('did not start');
  });
});

describe('the dry run before a download card', () => {
  const proposalOf = (text: string) => (JSON.parse(text) as { data: { proposal: Record<string, unknown> } }).data.proposal;
  const bodies: unknown[] = [];
  const tracerr = (text: string, status = 200) => ({
    baseUrl: 'http://t',
    token: 'x',
    fetch: (async (_u: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify(status === 200 ? { ok: true, result: { tool: 'search_missing', timing: { toolMs: 3 }, text } } : { ok: false, error: text }), { status });
    }) as never,
  });
  it('sends kind and dry_run, and puts the preview on the proposal', async () => {
    const t = proposeActionTool({ ...CFG, fetch: router() as never }, tracerr('Dry run: would ask Sonarr to search season 3 of "Survivor".'));
    const res = await callTool(t, { action: 'download', title: 'Survivor', season: 3 });
    expect(res.ok && proposalOf(res.text)).toMatchObject({ action: 'download', kind: 'series', preview: expect.stringContaining('Dry run: would ask Sonarr') });
    expect(bodies.at(-1)).toEqual({ title: 'Survivor', season: 3, kind: 'series', dry_run: true });
  });
  it('makes no proposal when tracerr refuses the dry run', async () => {
    const t = proposeActionTool({ ...CFG, fetch: router() as never }, tracerr('forbidden: caller lab-agent is read-only', 403));
    const res = await callTool(t, { action: 'download', title: 'Survivor', season: 3 });
    expect(!res.ok && res.error).toContain('write callers');
    const t2 = proposeActionTool({ ...CFG, fetch: router() as never }, tracerr('Radarr already has a file for "X", so nothing was changed.'));
    expect((await callTool(t2, { action: 'download', title: 'Never After Dark' })).ok).toBe(false);
  });
});

describe('a whole show in one ask', () => {
  const tracerrSays = (text: string, bodies: unknown[]) => ({
    baseUrl: 'http://t',
    token: 'x',
    fetch: (async (_u: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ ok: true, result: { tool: 'search_missing', timing: { toolMs: 3 }, text } }), { status: 200 });
    }) as never,
  });
  const turn = (input: Record<string, unknown>) => scripted([
    { content: [{ type: 'tool_use', id: 't1', name: 'request_action', input }], stop_reason: 'tool_use' },
    { content: [{ type: 'text', text: 'Sonarr has episodes missing.' }], stop_reason: 'end_turn' },
  ]);
  const run = async (text: string, input: Record<string, unknown>, bodies: unknown[] = []) =>
    ask('get all seasons of Survivor', new Map<string, LabTool>([['request_action', proposeActionTool({ ...CFG, fetch: router() as never }, tracerrSays(text, bodies))]]), turn(input), 'm');

  it('reads season 0 as the whole show and offers one card', async () => {
    const bodies: unknown[] = [];
    const res = await run('Dry run: would ask Sonarr to search all missing episodes of "Survivor". Missing: season 1 (2).', { action: 'download', title: 'Survivor', season: 0 }, bodies);
    expect(bodies).toEqual([{ title: 'Survivor', kind: 'series', dry_run: true }]);
    expect(res.proposals[0]).toMatchObject({ action: 'download', label: 'Search for missing episodes of Survivor (Sonarr)', preview: expect.stringContaining('season 1 (2)') });
    expect(res.proposals[0]).not.toHaveProperty('season');
    expect(res.answer).toBe('Sonarr has episodes missing.');
  });
  it('says why when the search is refused, whatever the model wrote', async () => {
    const why = 'Sonarr has no season 9 of "Survivor" (it has seasons 1 to 5), so nothing was changed.';
    const res = await run(why, { action: 'download', title: 'Survivor', season: 9 });
    expect(res.proposals).toEqual([]);
    expect(res.answer).toBe(`Sonarr has episodes missing.\n\nNothing was started: ${why}`);
  });
  it('keeps one title\'s refusal when another title gets a card', async () => {
    const t = proposeActionTool({ ...CFG, fetch: router() as never }, tracerrSays('Dry run: would ask Sonarr to search all missing episodes of "Survivor".', []));
    const use = (id: string, input: Record<string, unknown>) => ({ type: 'tool_use', id, name: 'request_action', input });
    const res = await ask('get Survivor and Nope Nope', new Map<string, LabTool>([['request_action', t]]), scripted([
      { content: [use('t1', { action: 'download', title: 'Nope Nope' }), use('t2', { action: 'download', title: 'Survivor' })], stop_reason: 'tool_use' },
      { content: [{ type: 'text', text: 'One card.' }], stop_reason: 'end_turn' },
    ]), 'm');
    expect(res.proposals).toHaveLength(1);
    expect(res.answer).toContain('Nothing was started: "Nope Nope" is not in the library');
  });
  it('keeps one season\'s refusal when another season of the show gets a card', async () => {
    const why = 'Sonarr has no season 9 of "Survivor" (it has seasons 1 to 5), so nothing was changed.';
    const t = proposeActionTool({ ...CFG, fetch: router() as never }, {
      baseUrl: 'http://t',
      token: 'x',
      fetch: (async (_u: string, init: { body: string }) => {
        const text = (JSON.parse(init.body) as { season?: number }).season === 9 ? why : 'Dry run: would ask Sonarr to search season 2 of "Survivor".';
        return new Response(JSON.stringify({ ok: true, result: { tool: 'search_missing', timing: { toolMs: 3 }, text } }), { status: 200 });
      }) as never,
    });
    const use = (id: string, season: number) => ({ type: 'tool_use', id, name: 'request_action', input: { action: 'download', title: 'Survivor', season } });
    const res = await ask('get seasons 9 and 2 of Survivor', new Map<string, LabTool>([['request_action', t]]), scripted([
      { content: [use('t1', 9), use('t2', 2)], stop_reason: 'tool_use' },
      { content: [{ type: 'text', text: 'One card.' }], stop_reason: 'end_turn' },
    ]), 'm');
    expect(res.proposals).toHaveLength(1);
    expect(res.answer).toContain(why);
  });
});

describe('replacing a wrong movie', () => {
  const ASK = 'a'.repeat(40);
  const noTool: LabTool = { name: 'x', description: 'd', input: z.object({}), run: async () => ({ source: 's', data: {} }) };
  const proposalOf = (text: string) => (JSON.parse(text) as { data: { proposal: Record<string, unknown> } }).data.proposal;
  const bodies: Array<Record<string, unknown>> = [];
  const tracerr = (text: string, status = 200) => ({
    baseUrl: 'http://t',
    token: 'x',
    fetch: (async (u: string, init: { body: string }) => {
      bodies.push({ url: u, ...JSON.parse(init.body) });
      return new Response(JSON.stringify(status === 200 ? { ok: true, result: { tool: 'request_replace_movie', timing: { toolMs: 3 }, text } } : { ok: false, error: text }), { status });
    }) as never,
  });
  const details = { file_id: 70, grab_id: 900, file: 'Never After Dark (2026)/x.mkv', size: 2147483648, release: 'N.A.D.1080p' };
  const DRY = `Dry run: would delete the file Never After Dark (2026)/x.mkv (2.0 GiB) of "Never After Dark", blocklist the release "N.A.D.1080p", and search for a different one.\nDETAILS ${JSON.stringify(details)}`;

  it('dry-runs first and carries the file and grab ids on the card', async () => {
    const t = proposeActionTool({ ...CFG, fetch: router() as never }, tracerr(DRY));
    const res = await callTool(t, { action: 'replace', title: 'Never After Dark' });
    expect(res.ok && proposalOf(res.text)).toMatchObject({ action: 'replace', title: 'Never After Dark', confirm: true, fileId: 70, grabId: 900, release: 'N.A.D.1080p', file: 'Never After Dark (2026)/x.mkv' });
    expect(bodies.at(-1)).toMatchObject({ url: 'http://t/api/tool/request_replace_movie', title: 'Never After Dark', dry_run: true });
  });
  it('makes no card when tracerr refuses, omits the ids, or the title is a show', async () => {
    const refuse = proposeActionTool({ ...CFG, fetch: router() as never }, tracerr('Radarr has no file for "Never After Dark", so there is nothing to replace. Nothing was changed.'));
    expect((await callTool(refuse, { action: 'replace', title: 'Never After Dark' })).ok).toBe(false);
    expect((await callTool(refuse, { action: 'replace', title: 'Never After Dark', kind: 'series' })).ok).toBe(false);
    const noIds = proposeActionTool({ ...CFG, fetch: router() as never }, tracerr('Dry run: would delete the file x of "Y", blocklist the release "Z", and search for a different one.'));
    expect((await callTool(noIds, { action: 'replace', title: 'Never After Dark' })).ok).toBe(false);
  });
  it('makes no card without tracerr configured', async () => {
    const t = proposeActionTool({ ...CFG, fetch: router() as never });
    expect((await callTool(t, { action: 'replace', title: 'Never After Dark' })).ok).toBe(false);
  });
  it('sends the dry run\'s ids on the live call and reports only a real deletion as done', async () => {
    const { replaceMovieViaTracerr } = await import('./tools/tracerr.js');
    const t = { fileId: 70, grabId: 900 };
    expect(await replaceMovieViaTracerr(tracerr('Radarr accepted: deleted the file x of "Y", blocklisted "Z", and queued a search for a replacement.'), 'Y', t)).toContain('deleted');
    expect(bodies.at(-1)).toMatchObject({ title: 'Y', expect_file_id: 70, expect_grab_id: 900, dry_run: false });
    await expect(replaceMovieViaTracerr(tracerr('The file or release of "Y" changed since the dry run, so nothing was changed.'), 'Y', t)).rejects.toThrow('did not replace');
    await expect(replaceMovieViaTracerr(tracerr('forbidden', 403), 'Y', t)).rejects.toThrow('write callers');
  });
  it('runs through the act endpoint with the ids, rejects a body without them, and a missing tool answers 404', async () => {
    const act = vi.fn().mockResolvedValue('done');
    const mk = (actReplace?: (t: string, f: number, g: number) => Promise<string>) =>
      createLabHandler({ askToken: ASK, tools: new Map([['x', noTool]]), callModel: async () => ({ content: [], stop_reason: 'end_turn' }), model: 'm', checks: {}, actReplace, actBazarr: undefined });
    const req = (body: unknown = { action: 'replace', title: 'Y', fileId: 70, grabId: 900 }) => new Request('http://127.0.0.1:3016/v1/media/act', { method: 'POST', headers: { authorization: `Bearer ${ASK}` }, body: JSON.stringify(body) });
    expect(await (await mk(act)(req())).json()).toEqual({ ok: true, message: 'done' });
    expect(act).toHaveBeenCalledWith('Y', 70, 900, undefined);
    expect((await mk(act)(req({ action: 'replace', title: 'Y' }))).status).toBe(400);
    expect((await mk(undefined)(req())).status).toBe(404);
  });
  const TWINS = { data: [{ radarrId: 7, title: 'The Runner', year: '2026', missing_subtitles: [] }, { radarrId: 8, title: 'Runner', year: '2019', missing_subtitles: [] }, { radarrId: 9, title: 'Never After Dark', year: '2024', missing_subtitles: [] }] };
  const twinRouter = () => router({ '/api/movies': () => json(TWINS) }) as never;

  it('turns two movies that share a title for tracerr into a card with their years', async () => {
    const t = proposeActionTool({ ...CFG, fetch: twinRouter() }, tracerr(DRY));
    const before = bodies.length;
    const res = await callTool(t, { action: 'replace', title: 'The Runner' });
    const p = res.ok && proposalOf(res.text);
    expect(p).toMatchObject({ action: 'choose', confirm: false });
    expect((p as unknown as { options: Array<{ label: string; reply: string }> }).options).toEqual([
      { label: 'The Runner (2026)', reply: 'Replace the file of the movie The Runner (2026)' },
      { label: 'Runner (2019)', reply: 'Replace the file of the movie Runner (2019)' },
    ]);
    expect(bodies.length).toBe(before); // no tracerr call: nothing to dry-run until the user picks
  });
  it('carries the year to tracerr once it is named, on the dry run and the card', async () => {
    const t = proposeActionTool({ ...CFG, fetch: twinRouter() }, tracerr(DRY));
    const res = await callTool(t, { action: 'replace', title: 'Runner', year: 2019 });
    expect(res.ok && proposalOf(res.text)).toMatchObject({ action: 'replace', title: 'Runner', year: 2019 });
    expect(bodies.at(-1)).toMatchObject({ title: 'Runner', year: 2019, dry_run: true });
  });
  it('ignores a year the model made up, and asks which movie instead of saying it is missing', async () => {
    const t = proposeActionTool({ ...CFG, fetch: twinRouter() }, tracerr(DRY));
    const res = await callTool(t, { action: 'replace', title: 'The Runner', year: 2019 });
    expect(res.ok && proposalOf(res.text)).toMatchObject({ action: 'choose' });
    const res2 = await callTool(t, { action: 'replace', title: 'The Runner', year: 1999 });
    expect(res2.ok && proposalOf(res2.text)).toMatchObject({ action: 'choose' });
    const res3 = await callTool(t, { action: 'replace', title: 'Never After Dark', year: 1999 });
    expect(res3.ok && proposalOf(res3.text)).toMatchObject({ action: 'replace', title: 'Never After Dark' });
  });
  it('sends no year when the title is not shared', async () => {
    const t = proposeActionTool({ ...CFG, fetch: twinRouter() }, tracerr(DRY));
    const res = await callTool(t, { action: 'replace', title: 'Never After Dark' });
    expect(res.ok && proposalOf(res.text).year).toBeUndefined();
    expect(bodies.at(-1)).not.toHaveProperty('year');
  });
  it('tells the model to answer plainly when a title is not in the library, with no card prompt', async () => {
    const t = proposeActionTool({ ...CFG, fetch: router() as never }, tracerr(DRY));
    const res = await callTool(t, { action: 'download', title: 'The Bear', season: 9 });
    expect(!res.ok && res.error).toContain('is not in the library');
    expect(!res.ok && res.error).toContain('Do not call choose');
  });
  it('wraps a tracerr refusal so the model answers in one plain sentence', async () => {
    const t = proposeActionTool({ ...CFG, fetch: router() as never }, tracerr('Radarr has no file for "Never After Dark", so there is nothing to replace. Nothing was changed.'));
    const res = await callTool(t, { action: 'replace', title: 'Never After Dark' });
    expect(!res.ok && res.error).toContain('Tell the user why in one plain sentence');
  });
});

describe('refreshing Plex', () => {
  const ASK = 'a'.repeat(40);
  const noTool: LabTool = { name: 'x', description: 'd', input: z.object({}), run: async () => ({ source: 's', data: {} }) };
  const proposalOf = (text: string) => (JSON.parse(text) as { data: { proposal: Record<string, unknown> } }).data.proposal;
  const bodies: Array<Record<string, unknown>> = [];
  const tracerr = (text: string, status = 200) => ({
    baseUrl: 'http://t',
    token: 'x',
    fetch: (async (u: string, init: { body: string }) => {
      bodies.push({ url: u, ...JSON.parse(init.body) });
      return new Response(JSON.stringify(status === 200 ? { ok: true, result: { tool: 'request_plex_refresh', timing: { toolMs: 3 }, text } } : { ok: false, error: text }), { status });
    }) as never,
  });
  const DRY = '[plex-gpu (236)] Dry run: would start a Plex scan of section "Movies" (1).\n[plex-remote (244)] Dry run: would start a Plex scan of section "Movies" (1).';
  const LIVE = '[plex-gpu (236)] Plex accepted a scan of section "Movies" (1). It has started the scan, not finished it.\n[plex-remote (244)] Plex accepted a scan of section "Movies" (1). It has started the scan, not finished it.';

  it('dry-runs first and offers a card for the title\'s section', async () => {
    const t = proposeActionTool({ ...CFG, fetch: router() as never }, tracerr(DRY));
    const res = await callTool(t, { action: 'plex_refresh', title: 'Never After Dark' });
    expect(res.ok && proposalOf(res.text)).toMatchObject({ action: 'plex_refresh', section: 'Movies', title: 'Never After Dark', confirm: true });
    expect(bodies.at(-1)).toMatchObject({ url: 'http://t/api/tool/request_plex_refresh', section: 'Movies', dry_run: true });
  });
  it('makes no card when one server will not scan, tracerr is refused, or tracerr is missing', async () => {
    const half = proposeActionTool({ ...CFG, fetch: router() as never }, tracerr(`${DRY.split('\n')[0]}\n[plex-remote (244)] Failed, nothing was changed: down`));
    expect((await callTool(half, { action: 'plex_refresh', title: 'Never After Dark' })).ok).toBe(false);
    const denied = proposeActionTool({ ...CFG, fetch: router() as never }, tracerr('forbidden', 403));
    expect((await callTool(denied, { action: 'plex_refresh', title: 'Never After Dark' })).ok).toBe(false);
    expect((await callTool(proposeActionTool({ ...CFG, fetch: router() as never }), { action: 'plex_refresh', title: 'Never After Dark' })).ok).toBe(false);
  });
  it('reports done only when every server accepted the scan, and sends no title', async () => {
    const { refreshPlexViaTracerr } = await import('./tools/tracerr.js');
    expect(await refreshPlexViaTracerr(tracerr(LIVE), 'Movies')).toContain('accepted');
    expect(bodies.at(-1)).toEqual({ url: 'http://t/api/tool/request_plex_refresh', section: 'Movies', dry_run: false });
    await expect(refreshPlexViaTracerr(tracerr(`${LIVE.split('\n')[0]}\n[plex-remote (244)] Failed, nothing was changed: down`), 'Movies')).rejects.toThrow('every server');
    await expect(refreshPlexViaTracerr(tracerr(''), 'Movies')).rejects.toThrow();
    await expect(refreshPlexViaTracerr(tracerr(LIVE), 'Music' as never)).rejects.toThrow('Movies or TV Shows');
  });
  it('runs through the act endpoint, rejects a bad section, and a missing tool answers 404', async () => {
    const act = vi.fn().mockResolvedValue('done');
    const mk = (actPlexRefresh?: (s: 'Movies' | 'TV Shows') => Promise<string>) =>
      createLabHandler({ askToken: ASK, tools: new Map([['x', noTool]]), callModel: async () => ({ content: [], stop_reason: 'end_turn' }), model: 'm', checks: {}, actPlexRefresh, actBazarr: undefined });
    const req = (body: unknown = { action: 'plex_refresh', section: 'TV Shows' }) => new Request('http://127.0.0.1:3016/v1/media/act', { method: 'POST', headers: { authorization: `Bearer ${ASK}` }, body: JSON.stringify(body) });
    expect(await (await mk(act)(req())).json()).toEqual({ ok: true, message: 'done' });
    expect(act).toHaveBeenCalledWith('TV Shows');
    expect((await mk(act)(req({ action: 'plex_refresh', section: 'Music' }))).status).toBe(400);
    expect((await mk(undefined)(req())).status).toBe(404);
  });
});

describe('seerr availability sync', () => {
  const ASK = 'a'.repeat(40);
  const noTool: LabTool = { name: 'x', description: 'd', input: z.object({}), run: async () => ({ source: 's', data: {} }) };
  const proposalOf = (text: string) => (JSON.parse(text) as { data: { proposal: Record<string, unknown> } }).data.proposal;
  const bodies: Array<Record<string, unknown>> = [];
  const tracerr = (text: string, status = 200) => ({
    baseUrl: 'http://t',
    token: 'x',
    fetch: (async (u: string, init: { body: string }) => {
      bodies.push({ url: u, ...JSON.parse(init.body) });
      return new Response(JSON.stringify(status === 200 ? { ok: true, result: { tool: 'request_seerr_sync', timing: { toolMs: 3 }, text } } : { ok: false, error: text }), { status });
    }) as never,
  });
  const DRY = "Dry run: would start seerr's availability-sync. It is idle now.";
  const LIVE = 'seerr accepted availability-sync. It has started the sync, not finished it.';

  it('dry-runs first and offers a title-less card', async () => {
    const t = proposeActionTool({ ...CFG, fetch: router() as never }, tracerr(DRY));
    const res = await callTool(t, { action: 'seerr_sync' });
    expect(res.ok && proposalOf(res.text)).toMatchObject({ action: 'seerr_sync', confirm: true });
    expect(bodies.at(-1)).toEqual({ url: 'http://t/api/tool/request_seerr_sync', dry_run: true });
  });
  it('makes no card when the dry run refuses, tracerr is refused, or tracerr is missing', async () => {
    const running = proposeActionTool({ ...CFG, fetch: router() as never }, tracerr('availability-sync is running. Nothing was changed.'));
    expect((await callTool(running, { action: 'seerr_sync' })).ok).toBe(false);
    const denied = proposeActionTool({ ...CFG, fetch: router() as never }, tracerr('forbidden', 403));
    expect((await callTool(denied, { action: 'seerr_sync' })).ok).toBe(false);
    expect((await callTool(proposeActionTool({ ...CFG, fetch: router() as never }), { action: 'seerr_sync' })).ok).toBe(false);
  });
  it('reports done only when seerr accepted the job, and sends no job name', async () => {
    const { seerrSyncViaTracerr } = await import('./tools/tracerr.js');
    expect(await seerrSyncViaTracerr(tracerr(LIVE))).toContain('accepted');
    expect(bodies.at(-1)).toEqual({ url: 'http://t/api/tool/request_seerr_sync', dry_run: false });
    await expect(seerrSyncViaTracerr(tracerr('availability-sync is running. Nothing was changed.'))).rejects.toThrow('did not start');
  });
  it('runs through the act endpoint, rejects extra keys, and a missing tool answers 404', async () => {
    const act = vi.fn().mockResolvedValue('done');
    const mk = (actSeerrSync?: () => Promise<string>) =>
      createLabHandler({ askToken: ASK, tools: new Map([['x', noTool]]), callModel: async () => ({ content: [], stop_reason: 'end_turn' }), model: 'm', checks: {}, actSeerrSync, actBazarr: undefined });
    const req = (body: unknown = { action: 'seerr_sync' }) => new Request('http://127.0.0.1:3016/v1/media/act', { method: 'POST', headers: { authorization: `Bearer ${ASK}` }, body: JSON.stringify(body) });
    expect(await (await mk(act)(req())).json()).toEqual({ ok: true, message: 'done' });
    expect((await mk(act)(req({ action: 'seerr_sync', job: 'other' }))).status).toBe(400);
    expect((await mk(undefined)(req())).status).toBe(404);
  });
});

describe('grabbing a held release', () => {
  const ASK = 'a'.repeat(40);
  const noTool: LabTool = { name: 'x', description: 'd', input: z.object({}), run: async () => ({ source: 's', data: {} }) };
  const proposalOf = (text: string) => (JSON.parse(text) as { data: { proposal: Record<string, unknown> } }).data.proposal;
  const bodies: Array<Record<string, unknown>> = [];
  const tracerr = (text: string, status = 200) => ({
    baseUrl: 'http://t',
    token: 'x',
    fetch: (async (u: string, init: { body: string }) => {
      bodies.push({ url: u, ...JSON.parse(init.body) });
      return new Response(JSON.stringify(status === 200 ? { ok: true, result: { tool: 'request_grab_release', timing: { toolMs: 3 }, text } } : { ok: false, error: text }), { status });
    }) as never,
  });
  const details = { guid: 'g-1', indexer_id: 3, release: 'N.A.D.1080p', seeders: 2 };
  const DRY = `Dry run: would grab "N.A.D.1080p" (2 seeders) for "Never After Dark", a release held only by the seeder minimum. 1 such release(s), 0 other release(s) are rejected for other reasons or not held.\nDETAILS ${JSON.stringify(details)}`;

  it('dry-runs first and carries the guid and indexer on the card', async () => {
    const t = proposeActionTool({ ...CFG, fetch: router() as never }, tracerr(DRY));
    const res = await callTool(t, { action: 'grab_release', title: 'Never After Dark' });
    expect(res.ok && proposalOf(res.text)).toMatchObject({ action: 'grab_release', title: 'Never After Dark', confirm: true, guid: 'g-1', indexerId: 3, release: 'N.A.D.1080p', seeders: 2 });
    expect(bodies.at(-1)).toMatchObject({ url: 'http://t/api/tool/request_grab_release', title: 'Never After Dark', dry_run: true });
  });
  it('makes no card when tracerr refuses, omits the ids, or tracerr is missing', async () => {
    const refuse = proposeActionTool({ ...CFG, fetch: router() as never }, tracerr('Radarr found 3 release(s) for "Never After Dark" and none is held only by the seeder minimum, so nothing was changed.'));
    expect((await callTool(refuse, { action: 'grab_release', title: 'Never After Dark' })).ok).toBe(false);
    const noIds = proposeActionTool({ ...CFG, fetch: router() as never }, tracerr('Dry run: would grab "Z" (2 seeders) for "Y", a release held only by the seeder minimum.'));
    expect((await callTool(noIds, { action: 'grab_release', title: 'Never After Dark' })).ok).toBe(false);
    expect((await callTool(proposeActionTool({ ...CFG, fetch: router() as never }), { action: 'grab_release', title: 'Never After Dark' })).ok).toBe(false);
  });
  it('sends the dry run\'s ids on the live call and reports only an accepted grab as done', async () => {
    const { grabReleaseViaTracerr } = await import('./tools/tracerr.js');
    const t = { guid: 'g-1', indexerId: 3 };
    expect(await grabReleaseViaTracerr(tracerr('Radarr accepted: grabbed "Z" (2 seeders) for "Y", overriding the seeder minimum.'), 'Y', t)).toContain('grabbed');
    expect(bodies.at(-1)).toMatchObject({ title: 'Y', expect_guid: 'g-1', expect_indexer_id: 3, dry_run: false });
    await expect(grabReleaseViaTracerr(tracerr('The held release of "Y" changed since the dry run, so nothing was changed.'), 'Y', t)).rejects.toThrow('did not grab');
    await expect(grabReleaseViaTracerr(tracerr('forbidden', 403), 'Y', t)).rejects.toThrow('write callers');
  });
  it('runs through the act endpoint with the ids, rejects a body without them, and a missing tool answers 404', async () => {
    const act = vi.fn().mockResolvedValue('done');
    const mk = (actGrabRelease?: (t: string, g: string, i: number) => Promise<string>) =>
      createLabHandler({ askToken: ASK, tools: new Map([['x', noTool]]), callModel: async () => ({ content: [], stop_reason: 'end_turn' }), model: 'm', checks: {}, actGrabRelease, actBazarr: undefined });
    const req = (body: unknown = { action: 'grab_release', title: 'Y', guid: 'g-1', indexerId: 3 }) => new Request('http://127.0.0.1:3016/v1/media/act', { method: 'POST', headers: { authorization: `Bearer ${ASK}` }, body: JSON.stringify(body) });
    expect(await (await mk(act)(req())).json()).toEqual({ ok: true, message: 'done' });
    expect(act).toHaveBeenCalledWith('Y', 'g-1', 3);
    expect((await mk(act)(req({ action: 'grab_release', title: 'Y' }))).status).toBe(400);
    expect((await mk(undefined)(req())).status).toBe(404);
  });
});

describe('blocklisting failing downloads', () => {
  const ASK = 'a'.repeat(40);
  const noTool: LabTool = { name: 'x', description: 'd', input: z.object({}), run: async () => ({ source: 's', data: {} }) };
  const proposalOf = (text: string) => (JSON.parse(text) as { data: { proposal: Record<string, unknown> } }).data.proposal;
  const bodies: Array<Record<string, unknown>> = [];
  const tracerr = (text: string, status = 200) => ({
    baseUrl: 'http://t',
    token: 'x',
    fetch: (async (u: string, init: { body: string }) => {
      bodies.push({ url: u, ...JSON.parse(init.body) });
      return new Response(JSON.stringify(status === 200 ? { ok: true, result: { tool: 'request_blocklist', timing: { toolMs: 3 }, text } } : { ok: false, error: text }), { status });
    }) as never,
  });
  const DRY = 'Dry run: would remove and blocklist 2 release(s) for "Never After Dark" in radarr: Rel A; Rel B.\nDETAILS {"service":"radarr","queue_ids":[5,12]}';

  it('dry-runs first and carries the queue ids on the card', async () => {
    const t = proposeActionTool({ ...CFG, fetch: router() as never }, tracerr(DRY));
    const res = await callTool(t, { action: 'blocklist', title: 'Never After Dark' });
    expect(res.ok && proposalOf(res.text)).toMatchObject({ action: 'blocklist', title: 'Never After Dark', confirm: true, queueIds: [5, 12] });
    expect(bodies.at(-1)).toMatchObject({ url: 'http://t/api/tool/request_blocklist', title: 'Never After Dark', dry_run: true });
  });
  it('makes no card when tracerr refuses, omits the ids, sends too many, or tracerr is missing', async () => {
    const none = proposeActionTool({ ...CFG, fetch: router() as never }, tracerr('radarr has 1 queue item(s) for "Never After Dark" and none is failing, so nothing was changed.'));
    expect((await callTool(none, { action: 'blocklist', title: 'Never After Dark' })).ok).toBe(false);
    const noIds = proposeActionTool({ ...CFG, fetch: router() as never }, tracerr('Dry run: would remove and blocklist 1 release(s) for "Y" in radarr: A.'));
    expect((await callTool(noIds, { action: 'blocklist', title: 'Never After Dark' })).ok).toBe(false);
    const many = proposeActionTool({ ...CFG, fetch: router() as never }, tracerr('Dry run: would remove and blocklist 6 release(s) for "Y" in radarr: A.\nDETAILS {"service":"radarr","queue_ids":[1,2,3,4,5,6]}'));
    expect((await callTool(many, { action: 'blocklist', title: 'Never After Dark' })).ok).toBe(false);
    expect((await callTool(proposeActionTool({ ...CFG, fetch: router() as never }), { action: 'blocklist', title: 'Never After Dark' })).ok).toBe(false);
  });
  it('sends the dry run\'s ids on the live call and reports only an accepted removal as done', async () => {
    const { blocklistViaTracerr } = await import('./tools/tracerr.js');
    expect(await blocklistViaTracerr(tracerr('radarr accepted removal and blocklisting of 2 of 2 release(s) for "Y": A; B. It searches for a replacement on its own.'), 'Y', [5, 12])).toContain('accepted removal');
    expect(bodies.at(-1)).toMatchObject({ title: 'Y', expect_queue_ids: [5, 12], dry_run: false });
    await expect(blocklistViaTracerr(tracerr('The failing items of "Y" changed since the dry run, so nothing was changed. Run a dry run again.'), 'Y', [5])).rejects.toThrow('did not blocklist');
    await expect(blocklistViaTracerr(tracerr('radarr accepted removal and blocklisting of 0 of 1 release(s) for "Y". Failed: A.'), 'Y', [5])).rejects.toThrow('did not blocklist');
    await expect(blocklistViaTracerr(tracerr('forbidden', 403), 'Y', [5])).rejects.toThrow('write callers');
    await expect(blocklistViaTracerr(tracerr(''), 'Y', [])).rejects.toThrow('queue ids');
  });
  it('runs through the act endpoint with the ids, rejects a body without them, and a missing tool answers 404', async () => {
    const act = vi.fn().mockResolvedValue('done');
    const mk = (actBlocklist?: (t: string, q: number[]) => Promise<string>) =>
      createLabHandler({ askToken: ASK, tools: new Map([['x', noTool]]), callModel: async () => ({ content: [], stop_reason: 'end_turn' }), model: 'm', checks: {}, actBlocklist, actBazarr: undefined });
    const req = (body: unknown = { action: 'blocklist', title: 'Y', queueIds: [5, 12] }) => new Request('http://127.0.0.1:3016/v1/media/act', { method: 'POST', headers: { authorization: `Bearer ${ASK}` }, body: JSON.stringify(body) });
    expect(await (await mk(act)(req())).json()).toEqual({ ok: true, message: 'done' });
    expect(act).toHaveBeenCalledWith('Y', [5, 12]);
    expect((await mk(act)(req({ action: 'blocklist', title: 'Y' }))).status).toBe(400);
    expect((await mk(act)(req({ action: 'blocklist', title: 'Y', queueIds: [] }))).status).toBe(400);
    expect((await mk(undefined)(req())).status).toBe(404);
  });
});

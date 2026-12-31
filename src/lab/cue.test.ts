/** A DM answered from the notes: the route, the sources, and the honest "not in the notes". */
import { describe, expect, it, vi } from 'bun:test';
import { z } from 'zod';
import type { CallModel, ModelResponse } from './agent.js';
import { answerFromNotes, LAB_REMEMBERED, NOT_IN_NOTES, NOT_LIVE, NOTES_REMEMBERED, routeQuestion, searchNotes, type NoteSearch } from './cue.js';
import { createLabHandler } from './server.js';
import type { LabTool } from './tools/index.js';

const ASK = 'a'.repeat(40);
const said = (text: string): ModelResponse => ({ content: [{ type: 'text', text }], stop_reason: 'end_turn' });
const model = (reply: unknown) => vi.fn<CallModel>(async () => said(typeof reply === 'string' ? reply : JSON.stringify(reply)));
const down = vi.fn<CallModel>(async () => {
  throw new Error('llm gateway answered HTTP 503: deferred: render mode');
});

const hit = (ref: string, relevant = true) => ({ ref, source: 'vault', title: `Title of ${ref}`, text: `Text of ${ref}`, relevant });
const found = (over: Partial<NoteSearch> = {}): NoteSearch => ({ hits: [hit('Systems/backups.md'), hit('PET-1')], noneRelevant: false, keywordOnly: false, staleHours: null, ...over });
const searching = (over: Partial<NoteSearch> = {}) => vi.fn(async () => found(over));

describe('routeQuestion', () => {
  it.each(['what is in the queue', 'download the movie Heat', 'why is season 2 stuck', 'is Dune in the library'])('keeps "%s" with the media assistant, with no model call', async (q) => {
    const call = model({ route: 'notes' });
    expect(await routeQuestion(q, [], call, 'm')).toBe('media');
    expect(call).not.toHaveBeenCalled();
  });
  it.each(['is the VPN up?', 'is plex working', 'is anything in the queue'])('keeps "%s" with media', async (q) => {
    expect(await routeQuestion(q, [], model({ route: 'lab' }), 'm')).toBe('media');
  });
  it.each(['is the host watchdog running?', 'is the merge queue stuck?', 'show me what is down'])('lets the model place "%s"', async (q) => {
    expect(await routeQuestion(q, [], model({ route: 'lab' }), 'm')).toBe('lab');
  });
  it('does not force a live follow-up back to the notes', async () => {
    expect(await routeQuestion('is it running right now?', [{ role: 'assistant', content: NOTES_REMEMBERED }], model({ route: 'lab' }), 'm')).toBe('lab');
  });
  it.each(['is it working?', 'is that healthy?'])('lets the model place "%s" after a notes answer', async (q) => {
    expect(await routeQuestion(q, [{ role: 'assistant', content: NOTES_REMEMBERED }], model({ route: 'lab' }), 'm')).toBe('lab');
  });
  it('gives the router the earlier question', async () => {
    const call = model({ route: 'lab' });
    await routeQuestion('and since when?', [{ role: 'user', content: 'is vault up' }, { role: 'assistant', content: LAB_REMEMBERED }], call, 'm');
    expect(JSON.stringify(call.mock.calls[0]![0].messages)).toContain('Earlier question: is vault up');
  });
  it('keeps a short reply to a media question', async () => {
    const call = model({ route: 'notes' });
    expect(await routeQuestion('The body', [{ role: 'assistant', content: 'Which one?' }], call, 'm')).toBe('media');
    expect(call).not.toHaveBeenCalled();
  });
  it('takes "notes:" as Cue, with no model call', async () => {
    expect(await routeQuestion('notes: the media queue', [], down, 'm')).toBe('notes');
  });
  it('asks the model for the rest', async () => {
    expect(await routeQuestion('how do the nightly backups work?', [], model({ route: 'notes' }), 'm')).toBe('notes');
    expect(await routeQuestion('is vault up right now?', [], model({ route: 'lab' }), 'm')).toBe('lab');
    expect(await routeQuestion('is Heat any good?', [], model({ route: 'media' }), 'm')).toBe('media');
  });
  it('keeps a follow-up to a notes answer', async () => {
    expect(await routeQuestion('when did we change that?', [{ role: 'assistant', content: NOTES_REMEMBERED }], down, 'm')).toBe('notes');
  });
  it('falls back to media when the model is down, unless the words ask for notes', async () => {
    expect(await routeQuestion('is Heat any good?', [], down, 'm')).toBe('media');
    expect(await routeQuestion('how do the nightly backups work?', [], down, 'm')).toBe('notes');
    expect(await routeQuestion('is Heat any good?', [], model('not json'), 'm')).toBe('media');
  });
});

describe('answerFromNotes', () => {
  const Q = 'where do the nightly backups go?';
  it('answers with the refs of the passages the model used, and says it is not a live check', async () => {
    const call = model({ found: true, answer: 'They go to MinIO.', sources: [1, 1, 9] });
    const r = await answerFromNotes(Q, searching(), call, 'm');
    expect(r.answer).toContain('They go to MinIO.');
    expect(r.answer).toContain('`Systems/backups.md`');
    expect(r.answer).not.toContain('PET-1');
    expect(r.answer).toContain(NOT_LIVE);
    expect(r.remember).toBe(NOTES_REMEMBERED);
    expect(String((call.mock.calls[0]![0].messages as Array<{ content: string }>)[0]!.content)).toContain('Text of Systems/backups.md');
  });
  it.each([
    ['says it did not find it', { found: false, answer: 'maybe', sources: [1] }],
    ['cites nothing', { found: true, answer: 'They go to MinIO.', sources: [] }],
    ['cites a passage it was not given', { found: true, answer: 'They go to MinIO.', sources: [7] }],
  ])('does not pass on an answer that %s', async (_name, reply) => {
    const r = await answerFromNotes(Q, searching(), model(reply), 'm');
    expect(r.answer.startsWith(NOT_IN_NOTES)).toBe(true);
    expect(r.answer).not.toContain('MinIO');
    expect(r.answer).toContain('Closest notes:');
  });
  it('asks no model when the reranker picked nothing', async () => {
    const call = model({});
    const r = await answerFromNotes(Q, searching({ noneRelevant: true }), call, 'm');
    expect(r.answer.startsWith(NOT_IN_NOTES)).toBe(true);
    expect(call).not.toHaveBeenCalled();
  });
  it('still lists the notes while the lab renders', async () => {
    const r = await answerFromNotes(Q, searching(), down, 'm');
    expect(r.answer).toContain('Qwen is busy while the lab renders.');
    expect(r.answer).toContain('`Systems/backups.md`');
    expect(r.incomplete).toBe(true);
  });
  it('says a failed search is not an empty one', async () => {
    const r = await answerFromNotes(Q, async () => Promise.reject(new Error('x')), model({}), 'm');
    expect(r.answer).toContain('I could not read the notes');
    expect(r.toolCalls).toEqual([{ name: 'search_knowledge', ok: false }]);
  });
  it('says when the search was keyword only or old, and leaves no live link', async () => {
    const r = await answerFromNotes(Q, searching({ keywordOnly: true, staleHours: 30 }), model({ found: true, answer: '[go](https://x.example) @everyone', sources: [1] }), 'm');
    expect(r.answer).toContain('Only a keyword search ran');
    expect(r.answer).toContain('30 hours old');
    expect(r.answer).not.toContain('https://');
    expect(r.answer).not.toContain('@everyone');
  });
  it('searches with the earlier question for a follow-up', async () => {
    const search = searching();
    await answerFromNotes('when did we change that?', search, model({ found: false }), 'm', undefined, 'how do backups work');
    expect(search).toHaveBeenCalledWith('how do backups work when did we change that?', undefined);
  });
});

describe('searchNotes', () => {
  const cfg = (fetchImpl: unknown) => ({ baseUrl: 'http://s', token: 't'.repeat(40), fetch: fetchImpl as typeof fetch });
  it('asks for a rerank and falls back to keywords on a 502', async () => {
    const urls: string[] = [];
    const out = await searchNotes(
      cfg(async (url: string) => {
        urls.push(url);
        return urls.length === 1 ? new Response('', { status: 502 }) : Response.json({ hits: [], rerank: { ok: false } });
      }),
      'backups',
    );
    expect(urls[0]).toContain('rerank=1');
    expect(urls[1]).toContain('mode=keyword');
    expect(out).toMatchObject({ keywordOnly: true, noneRelevant: false });
  });
  it('throws on a failed read', async () => {
    await expect(searchNotes(cfg(async () => new Response('', { status: 401 })), 'backups')).rejects.toThrow('HTTP 401');
  });
});

describe('POST /v1/media/ask with Cue', () => {
  const tool = (name: string): LabTool => ({ name, description: name, input: z.object({}), run: async () => ({ source: name, data: {} }) });
  const post = (question: string) => new Request('http://x/v1/media/ask', { method: 'POST', headers: { authorization: `Bearer ${ASK}` }, body: JSON.stringify({ question }) });
  const make = (call: CallModel, noteSearch = searching()) =>
    createLabHandler({ askToken: ASK, tools: new Map([['list_guests', tool('list_guests')]]), mediaTools: new Map([['list_queue', tool('list_queue')]]), callModel: call, model: 'm', checks: {}, noteSearch });

  it('answers a notes question from the notes', async () => {
    const call = vi.fn<CallModel>(async (body) => said(JSON.stringify(String((body.system as Array<{ text: string }>)[0]!.text).startsWith('Pick') ? { route: 'notes' } : { found: true, answer: 'To MinIO.', sources: [2] })));
    const body = (await (await make(call)(post('how do the backups work?'))).json()) as { answer: string; remember: string };
    expect(body.answer).toContain('To MinIO.');
    expect(body.answer).toContain('`PET-1`');
    expect(body.remember).toBe(NOTES_REMEMBERED);
  });
  it('leaves a media question alone', async () => {
    const search = searching();
    const call = model('The queue is empty.');
    const body = (await (await make(call, search)(post('what is in the queue'))).json()) as { answer: string };
    expect(body.answer).toBe('The queue is empty.');
    expect(search).not.toHaveBeenCalled();
    expect((call.mock.calls[0]![0].tools as Array<{ name: string }>).map((t) => t.name)).toEqual(['list_queue']);
  });
  it('still marks an answer read from a stored note as not live', async () => {
    let turn = 0;
    const call = vi.fn<CallModel>(async (body) => {
      if (body.format) return said('{"route":"lab"}');
      return ++turn === 1 ? { content: [{ type: 'tool_use', id: 't1', name: 'get_host_note', input: {} }], stop_reason: 'tool_use' } : said('The note says it is up.');
    });
    const handler = createLabHandler({ askToken: ASK, tools: new Map([['get_host_note', tool('get_host_note')]]), mediaTools: new Map(), callModel: call, model: 'm', checks: {}, noteSearch: searching() });
    const body = (await (await handler(post('is vault up right now?'))).json()) as { answer: string };
    expect(body.answer).toContain(NOT_LIVE);
  });
  it('gives a live question the lab tools', async () => {
    const call = vi.fn<CallModel>(async (body) => said(body.format ? '{"route":"lab"}' : 'Vault is up.'));
    // No live tool ran here, so the answer is marked.
    const body = (await (await make(call)(post('is vault up right now?'))).json()) as { answer: string; remember: string };
    expect(body.remember).toBe(LAB_REMEMBERED);
    expect(body.answer).toContain(NOT_LIVE);
    expect((call.mock.calls[1]![0].tools as Array<{ name: string }>).map((t) => t.name)).toEqual(['list_guests']);
  });
});

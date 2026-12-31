import { describe, expect, test } from 'bun:test';
import { renderStatus, setRenderMode } from './renderMode.js';

const g = { url: 'http://g', token: 't' };
const answer = (body: unknown, status = 200) => (async () => Response.json(body, { status })) as unknown as typeof fetch;

describe('setRenderMode', () => {
  test('says on only when the gateway reports an end time', async () => {
    expect(await setRenderMode(g, true, answer({ renderAllUntil: '2026-12-28T12:00:00Z' }))).toStartWith('Render mode is on');
    expect(await setRenderMode(g, true, answer({ renderAllUntil: null }))).toStartWith('❌');
    expect(await setRenderMode(g, true, answer({}, 400))).toContain('HTTP 400');
    expect(await setRenderMode(g, false, answer({}))).toContain('off');
    expect(await setRenderMode(null, true)).toStartWith('❌');
  });

  test('says a refused spare card and a mode that has not let go', async () => {
    const until = '2026-12-28T12:00:00Z';
    expect(await setRenderMode(g, true, answer({ renderAllUntil: until }))).toContain('Every GPU renders');
    expect(await setRenderMode(g, true, answer({ renderAllUntil: until, renderSpareRefused: true }))).toContain('refused the spare GPU');
    expect(await setRenderMode(g, false, answer({ renderHolds: ['a', 'b'], lanes: [{}, {}] }))).toStartWith('Render mode is ending');
    expect(await setRenderMode(g, false, answer({ renderHolds: ['a'], lanes: [{}, {}] }))).toStartWith('Render mode is off');
  });
});

describe('renderStatus', () => {
  const g = { url: 'http://gw', token: 't' };
  const view = { renderMode: true, renderAllUntil: '2026-12-31T17:51:00Z', cards: ['laptop', '3060ti'], relay: 'ok', job: { id: 'bus-clay', done: 100, total: 466, secondsLeft: 600 }, queue: { waiting: 2, running: 0 } };
  const answer = (body: unknown, status = 200) => (async () => Response.json(body as object, { status })) as unknown as typeof fetch;

  test('says the frames, the finish time, the cards, the mode and the queue', async () => {
    const text = await renderStatus(g, answer(view), 0);
    expect(text).toContain('**bus-clay**: 100 of 466 frames, done about <t:600:t>.');
    expect(text).toContain('GPUs held for rendering: laptop, 3060ti.');
    expect(text).toContain('Render mode is on until');
    expect(text).toContain('Qwen jobs: 2 waiting, 0 running.');
  });

  test('says unknown when the relay or the gateway does not answer', async () => {
    expect(await renderStatus(g, answer({ ...view, relay: 'unreachable', job: null }))).toContain('the job is unknown');
    expect(await renderStatus(g, answer({}, 404))).toStartWith('❌');
    expect(await renderStatus(null)).toStartWith('❌');
  });
});

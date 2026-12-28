import { describe, expect, test } from 'bun:test';
import { setRenderMode } from './renderMode.js';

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
});

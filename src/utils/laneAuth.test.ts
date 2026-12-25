import { describe, expect, test } from 'bun:test';
import { DOOR_ORIGINS, laneFetch, parseLaneAuth } from './laneAuth.js';

const TOKEN = 'a'.repeat(64);
const BOTH = DOOR_ORIGINS.map((o) => `${o}=${TOKEN}`).join(',');

describe('parseLaneAuth', () => {
  test('reads both door origins, and nothing from an empty value', () => {
    expect([...parseLaneAuth(BOTH).keys()]).toEqual(DOOR_ORIGINS);
    expect(parseLaneAuth(undefined).size).toBe(0);
    expect(parseLaneAuth('  ').size).toBe(0);
  });

  test('refuses any other origin and any malformed entry, without echoing the value', () => {
    const others = ['http://192.168.50.246:11434', 'http://192.168.50.247:11444', 'https://192.168.50.246:11444', 'http://evil.test', 'http://192.168.50.246:11444/', 'http://x@192.168.50.246:11444'];
    for (const raw of [...others.map((o) => `${o}=${TOKEN}`), TOKEN, `${DOOR_ORIGINS[0]}=short`, `${DOOR_ORIGINS[0]}=${TOKEN} x`, `${BOTH},${BOTH}`]) {
      let message = '';
      try {
        parseLaneAuth(raw);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toStartWith('LLM_LANE_AUTH: entry ');
      expect(message).not.toContain(TOKEN);
    }
  });
});

describe('laneFetch', () => {
  const seen: Array<{ url: string; auth: string | null; redirect?: string }> = [];
  const base = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    seen.push({ url, auth: headers.get('authorization'), redirect: init?.redirect });
    return new Response('ok');
  }) as typeof fetch;
  const f = laneFetch(parseLaneAuth(BOTH), base);

  test('sends the bearer to the door ports only', async () => {
    seen.length = 0;
    await f(`${DOOR_ORIGINS[0]}/api/chat`, { method: 'POST' });
    await f(new URL(`${DOOR_ORIGINS[1]}/api/tags`));
    await f(new Request(`${DOOR_ORIGINS[0]}/api/version`));
    await f('http://192.168.50.246:11434/api/chat');
    await f('http://192.168.50.237:11444/api/chat');
    await f('https://api.github.com/');
    expect(seen.map((s) => s.auth)).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`, `Bearer ${TOKEN}`, null, null, null]);
    expect(seen[0]!.redirect).toBe('error');
  });

  test("keeps a caller's own authorization", async () => {
    seen.length = 0;
    await f(`${DOOR_ORIGINS[0]}/api/chat`, { headers: { authorization: 'Bearer own' } });
    expect(seen[0]!.auth).toBe('Bearer own');
  });
});

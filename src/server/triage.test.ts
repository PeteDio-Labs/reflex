import { describe, expect, test } from 'bun:test';
import { withRequestId } from '../utils/requestId.js';
import { TRIAGE_BUSY, skillTriager, gatewayTriager, clampTimeout, limited, ollamaTriager, parseTriage, plain, triageNote, triagerFromEnv } from './triage.js';

const reply = (content: string) => (async () => new Response(JSON.stringify({ message: { content } }))) as unknown as typeof fetch;

describe('parseTriage', () => {
  test('reads the three fields', () => {
    expect(parseTriage('{"act":true,"why":"vzdump failed","step":"The backup needs another run"}')).toEqual({ act: true, why: 'vzdump failed', step: 'The backup needs another run' });
  });
  test('strips think blocks and surrounding text', () => {
    expect(parseTriage('<think>x</think> ok {"act":false,"why":"blip","step":""} done')?.act).toBe(false);
  });
  test.each(['', 'not json', '{"act":"yes","why":"a","step":"b"}', '{"act":true,"why":"a","step":""}', '{"act":true,"step":"b"}', '[]'])('rejects %p', (s) => {
    expect(parseTriage(s)).toBeNull();
  });
  test('caps long fields', () => {
    expect(parseTriage(JSON.stringify({ act: true, why: 'w'.repeat(900), step: 's' }))?.why.length).toBe(200);
  });
});

describe('triageNote', () => {
  test('adds a line only when action is needed', () => {
    expect(triageNote({ act: true, why: 'disk full', step: 'Free space is low on 244' })).toContain('unverified');
    expect(triageNote({ act: false, why: 'blip', step: '' })).toBeUndefined();
    expect(triageNote(null)).toBeUndefined();
  });
});

describe('ollamaTriager', () => {
  const s = { url: 'http://x', model: 'm', timeoutMs: 100 };
  test('returns a parsed result', async () => {
    const t = ollamaTriager(s, reply('{"act":true,"why":"a","step":"b"}'));
    expect((await t({ monitor: 'm', detail: 'd' }))?.step).toBe('b');
  });
  test('returns null for an off-format reply', async () => {
    expect(await ollamaTriager(s, reply('sorry'))({ monitor: 'm', detail: '' })).toBeNull();
  });
  test('throws on an HTTP error so the caller logs it', async () => {
    const f = (async () => new Response('no', { status: 500 })) as unknown as typeof fetch;
    await expect(ollamaTriager(s, f)({ monitor: 'm', detail: '' })).rejects.toThrow('500');
  });
});

describe('triagerFromEnv', () => {
  test('is off with no URL or a bad one', () => {
    expect(triagerFromEnv({})).toBeNull();
    expect(triagerFromEnv({ TRIAGE_OLLAMA_URL: 'nope' })).toBeNull();
  });
  test('is on with a URL', () => {
    expect(triagerFromEnv({ TRIAGE_OLLAMA_URL: 'http://192.168.50.246:11434' })).not.toBeNull();
  });
});

describe('untrusted text', () => {
  test('plain removes links, mentions and markdown', () => {
    expect(plain('a url https://example.test, a mention @everyone, `code`, [label](target) and **bold** appear')).toBe('a url link removed a mention everyone, code, labeltarget and bold appear');
  });
  test('a parsed step carries no link or mention', () => {
    const r = parseTriage(JSON.stringify({ act: true, why: 'a url https://x.test is present', step: 'a mention of @here appears' }));
    expect(r?.why).toBe('a url link removed is present');
    expect(r?.step).not.toContain('@');
  });
  test('the note is framed as an unverified suggestion', () => {
    expect(triageNote({ act: true, why: 'a', step: 'b' })).toContain('unverified');
  });
});

describe('limits', () => {
  test('clampTimeout falls back for a bad value', () => {
    expect(clampTimeout('-1')).toBe(4000);
    expect(clampTimeout('999999')).toBe(4000);
    expect(clampTimeout('abc')).toBe(4000);
    expect(clampTimeout('2500')).toBe(2500);
    expect(clampTimeout(undefined)).toBe(4000);
  });
  test('a call over the concurrency limit is skipped, not queued', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const t = limited(async () => { await gate; return { act: true, why: 'a', step: 'b' }; }, 1);
    const first = t({ monitor: 'a', detail: '' });
    const skipped = await t({ monitor: 'b', detail: '' });
    expect(skipped).toBe(TRIAGE_BUSY);
    expect(triageNote(skipped)).toBeUndefined();
    release();
    expect((await first)?.step).toBe('b');
  });
});

describe('gatewayTriager', () => {
  const G = { url: 'http://127.0.0.1:3100', token: 'g'.repeat(40) };
  const S = { url: 'http://o:11434', model: 'qwen3:8b', timeoutMs: 1000 };
  const good = '{"act":true,"why":"disk full","step":"free space"}';
  test('asks the gateway as kuma-triage at priority 0 with JSON format', async () => {
    const f = (async (_u: string, init: RequestInit) => {
      const b = JSON.parse(String(init.body));
      expect(b).toMatchObject({ caller: 'kuma-triage', priority: 0, format: 'json' });
      return new Response(JSON.stringify({ ok: true, text: good, toolCalls: [], tokensIn: 1, tokensOut: 1 }));
    }) as unknown as typeof fetch;
    expect(await gatewayTriager(G, S, null, f)({ monitor: 'm', detail: 'd' })).toEqual({ act: true, why: 'disk full', step: 'free space' });
  });
  test('falls back to the direct triager when the gateway is unreachable', async () => {
    const f = (async () => { throw Object.assign(new Error('Unable to connect'), { code: 'ConnectionRefused' }); }) as unknown as typeof fetch;
    const direct = async () => ({ act: false, why: 'blip', step: '' });
    expect(await gatewayTriager(G, S, direct, f)({ monitor: 'm', detail: 'd' })).toEqual({ act: false, why: 'blip', step: '' });
  });
  test('does not fall back when the gateway answers with an error', async () => {
    const f = (async () => new Response('{"error":"x"}', { status: 502 })) as unknown as typeof fetch;
    let called = false;
    const direct = async () => { called = true; return null; };
    await expect(gatewayTriager(G, S, direct, f)({ monitor: 'm', detail: 'd' })).rejects.toThrow('502');
    expect(called).toBe(false);
  });
});

describe('gatewayTriager timeout', () => {
  test('does not ask Ollama direct when the gateway accepted the call but answered late', async () => {
    const f = (async () => { throw new DOMException('timed out', 'TimeoutError'); }) as unknown as typeof fetch;
    let called = false;
    const direct = async () => { called = true; return null; };
    await expect(gatewayTriager({ url: 'http://127.0.0.1:3100', token: 'g'.repeat(40) }, { url: 'http://o', model: 'm', timeoutMs: 50 }, direct, f)({ monitor: 'm', detail: 'd' })).rejects.toThrow('no answer');
    expect(called).toBe(false);
  });
});

describe('gatewayTriager hosted fallback', () => {
  const G = { url: 'http://127.0.0.1:3100', token: 'g'.repeat(40) };
  const S = { url: 'http://o:11434', model: 'qwen3:8b', timeoutMs: 1000 };
  const H = { provider: 'haiku' as const, timeoutMs: 1000 };
  const failed = JSON.stringify({ ok: false, text: '', record: { result: 'error', error: 'EHOSTUNREACH: Unable to connect' } });
  const routes = (ask: () => Response) => {
    const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
    const f = (async (u: string, init: RequestInit) => {
      seen.push({ url: u, body: JSON.parse(String(init.body)) });
      return u.endsWith('/v1/chat') ? new Response(failed, { status: 502 }) : ask();
    }) as unknown as typeof fetch;
    return { f, seen };
  };
  test('asks haiku through the gateway when the local model failed there, and marks the hint hosted', async () => {
    const { f, seen } = routes(() => new Response(JSON.stringify({ ok: true, text: '{"act":true,"why":"host down","step":"Check pve01"}' })));
    const r = await gatewayTriager(G, S, null, f, H)({ monitor: 'm', detail: 'd' });
    expect(r).toEqual({ act: true, why: 'host down', step: 'Check pve01', by: 'hosted' });
    expect(seen.map((x) => x.url)).toEqual(['http://127.0.0.1:3100/v1/chat', 'http://127.0.0.1:3100/v1/ask']);
    expect(seen[1]!.body).toMatchObject({ caller: 'kuma-triage', provider: 'haiku', priority: 0 });
    expect(Object.keys(seen[1]!.body).sort()).toEqual(['caller', 'maxTokens', 'priority', 'prompt', 'provider', 'requestId', 'system']);
    expect(triageNote(r)).toContain('hosted model (unverified)');
  });
  test('stays local only when the fallback is off', async () => {
    const { f, seen } = routes(() => new Response('{}'));
    await expect(gatewayTriager(G, S, null, f)({ monitor: 'm', detail: 'd' })).rejects.toThrow('502');
    expect(seen.length).toBe(1);
  });
  test('a hosted failure throws, and an off-format hosted reply is no hint', async () => {
    const bad = routes(() => new Response('{"ok":false,"record":{"result":"budget_blocked"}}', { status: 429 }));
    await expect(gatewayTriager(G, S, null, bad.f, H)({ monitor: 'm', detail: 'd' })).rejects.toThrow('429');
    const off = routes(() => new Response(JSON.stringify({ ok: true, text: 'sorry' })));
    expect(await gatewayTriager(G, S, null, off.f, H)({ monitor: 'm', detail: 'd' })).toBeNull();
  });
  test.each([
    [400, '{"error":"unknown field: x"}'],
    [401, '{"error":"unauthorized"}'],
    [502, '<html>bad gateway</html>'],
    [502, '{"ok":false,"record":{"result":"budget_blocked"}}'],
  ])('a %i that is not a recorded local failure sends nothing to the hosted lane', async (status, body) => {
    const seen: string[] = [];
    const f = (async (u: string) => { seen.push(u); return new Response(body, { status }); }) as unknown as typeof fetch;
    await expect(gatewayTriager(G, S, null, f, H)({ monitor: 'm', detail: 'd' })).rejects.toThrow(String(status));
    expect(seen).toEqual(['http://127.0.0.1:3100/v1/chat']);
  });
  test('a late local answer never reaches the hosted lane', async () => {
    let n = 0;
    const f = (async () => { n++; throw new DOMException('timed out', 'TimeoutError'); }) as unknown as typeof fetch;
    await expect(gatewayTriager(G, S, null, f, H)({ monitor: 'm', detail: 'd' })).rejects.toThrow('no answer');
    expect(n).toBe(1);
  });
  test('triagerFromEnv turns it on only for TRIAGE_HOSTED_FALLBACK=haiku', async () => {
    const orig = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (u: string) => { seen.push(String(u)); return String(u).endsWith('/v1/chat') ? new Response(failed, { status: 502 }) : new Response(JSON.stringify({ ok: true, text: '{"act":false,"why":"blip","step":""}' })); }) as unknown as typeof fetch;
    const base = { TRIAGE_OLLAMA_URL: 'http://o:11434', LLM_GATEWAY_URL: G.url, LLM_GATEWAY_TOKEN: G.token };
    try {
      await expect(triagerFromEnv({ ...base, TRIAGE_HOSTED_FALLBACK: 'opus' })!({ monitor: 'm', detail: 'd' })).rejects.toThrow('502');
      expect((await triagerFromEnv({ ...base, TRIAGE_HOSTED_FALLBACK: 'haiku' })!({ monitor: 'm', detail: 'd' }))?.by).toBe('hosted');
    } finally {
      globalThis.fetch = orig;
    }
    expect(seen.filter((u) => u.endsWith('/v1/ask')).length).toBe(1);
  });
});

describe('skillTriager restart offer (PET-1069)', () => {
  const settings = { url: 'http://127.0.0.1:3016', token: 't', timeoutMs: 1000 };
  const ans = (offer: unknown): typeof fetch => (async () => new Response(JSON.stringify({ result: { act: true, why: 'port closed', step: 'check it' }, by: 'model', evidence: [], ...(offer === undefined ? {} : { offer }) }), { status: 200 })) as unknown as typeof fetch;
  const run = (offer: unknown) => skillTriager(settings, async () => null, ans(offer), () => {})({ monitor: 'bazarr', detail: '' });
  test('carries a three-digit restartVmid from Pulse', async () => {
    expect((await run({ restartVmid: 222 }))?.restartVmid).toBe(222);
  });
  test('drops a value that is not a three-digit integer, and carries none when Pulse sends no offer', async () => {
    for (const bad of [{ restartVmid: '222' }, { restartVmid: 22 }, { restartVmid: 2222 }, { restartVmid: 2.5 }, { restartVmid: null }, 'x', {}]) {
      expect((await run(bad))?.restartVmid).toBeUndefined();
    }
    expect((await run(undefined))?.restartVmid).toBeUndefined();
  });
});

describe('skillTriager', () => {
  const settings = { url: 'http://127.0.0.1:3016', token: 't'.repeat(40), timeoutMs: 1000 };
  const fallback = async () => ({ act: true, why: 'plain why', step: 'plain step' });
  const pulse = (status: number, body: unknown) => (async (url: string | URL | Request, init?: RequestInit) => {
    pulse.calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  pulse.calls = [] as Array<{ url: string; init?: RequestInit }>;

  test('returns the skill hint with what was read, and sends only the monitor and the message', async () => {
    pulse.calls = [];
    const t = skillTriager(settings, fallback, pulse(200, { result: { act: true, why: 'Guest 236 is stopped.', step: 'Start guest 236.' }, by: 'model', evidence: ['guest 236 from Proxmox', '40 monitors, 1 not up'] }), () => {});
    const r = await t({ monitor: 'plex-gpu 236', detail: 'refused' });
    expect(r).toMatchObject({ act: true, step: 'Start guest 236.', evidence: ['guest 236 from Proxmox', '40 monitors, 1 not up'] });
    expect(r?.by).toBeUndefined();
    expect(pulse.calls[0]?.url).toBe('http://127.0.0.1:3016/v1/skill/alert');
    expect(JSON.parse(String(pulse.calls[0]?.init?.body))).toEqual({ monitor: 'plex-gpu 236', detail: 'refused' });
    expect(triageNote(r)).toContain('Read: guest 236 from Proxmox; 40 monitors, 1 not up');
  });

  test('labels a template answer as reads with no model', async () => {
    const t = skillTriager(settings, fallback, pulse(200, { result: { act: true, why: 'Proxmox reports guest 236 as stopped.', step: 'Find out why.' }, by: 'template', evidence: [] }), () => {});
    const r = await t({ monitor: 'm', detail: 'd' });
    expect(r?.by).toBe('reads');
    expect(triageNote(r)).toStartWith('**From the lab reads, no model:**');
    expect(triageNote(r)).not.toContain('Read:');
  });

  test('falls back to plain triage on a 404, a 429, an empty result, a bad shape and a network error', async () => {
    const warns: string[] = [];
    for (const f of [pulse(404, { error: 'the alert skill is off' }), pulse(429, {}), pulse(200, { result: null, by: 'none', evidence: [] }), pulse(200, { result: { act: 'yes' }, by: 'model' }), (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch]) {
      const r = await skillTriager(settings, fallback, f, (m) => warns.push(m))({ monitor: 'm', detail: 'd' });
      expect(r).toEqual({ act: true, why: 'plain why', step: 'plain step' });
    }
    expect(warns.length).toBe(5);
  });

  test('strips markup from the read lines and caps how many are shown', () => {
    const note = triageNote({ act: true, why: 'w', step: 's', evidence: ['a @everyone [x](http://evil.test)', 'b', 'c', 'd', 'e'] });
    expect(note).not.toContain('@');
    expect(note).not.toContain('http');
    expect(note).toContain('Read: ');
    expect(note?.split('; ').length).toBe(3);
  });

  test('triagerFromEnv asks the skill only when TRIAGE_SKILL is on and the ask bearer is set, and says why it is off', async () => {
    const hits = async (env: Record<string, string>): Promise<{ urls: string[]; warns: string[] }> => {
      const urls: string[] = [];
      const warns: string[] = [];
      const f = (async (u: string | URL | Request) => { urls.push(String(u)); return new Response(JSON.stringify({ result: { act: true, why: 'w', step: 's' }, by: 'model', evidence: [], message: { content: '{"act":false,"why":"blip","step":""}' } }), { status: 200 }); }) as unknown as typeof fetch;
      await triagerFromEnv(env, f, (m) => warns.push(m))?.({ monitor: 'm', detail: 'd' });
      return { urls, warns };
    };
    const TOKEN = 'x'.repeat(40);
    const OLLAMA = 'http://192.168.50.246:11434';
    expect((await hits({ TRIAGE_OLLAMA_URL: OLLAMA, TRIAGE_SKILL: 'on', LAB_ASK_TOKEN: TOKEN })).urls).toEqual(['http://127.0.0.1:3016/v1/skill/alert']);
    expect((await hits({ TRIAGE_OLLAMA_URL: OLLAMA, LAB_ASK_TOKEN: TOKEN })).urls.join(' ')).not.toContain('/v1/skill/alert');
    const noToken = await hits({ TRIAGE_OLLAMA_URL: OLLAMA, TRIAGE_SKILL: 'on' });
    expect(noToken.urls.join(' ')).not.toContain('/v1/skill/alert');
    expect(noToken.warns.join(' ')).toContain('LAB_ASK_TOKEN is empty');
    // With no Ollama URL the skill still runs, through Pulse.
    expect((await hits({ TRIAGE_SKILL: 'on', LAB_ASK_TOKEN: TOKEN })).urls).toEqual(['http://127.0.0.1:3016/v1/skill/alert']);
    expect(triagerFromEnv({}, fetch, () => {})).toBeNull();
  });
});

test('the alert skill gets the alert request ID, so one ID follows the triage to the gateway (PET-1081)', async () => {
  let sent: Record<string, string> = {};
  const f = (async (_u: unknown, init?: RequestInit) => {
    sent = init!.headers as Record<string, string>;
    return new Response(JSON.stringify({ result: { act: false, why: 'blip', step: '' } }));
  }) as unknown as typeof fetch;
  const run = skillTriager({ url: 'http://127.0.0.1:3016', token: 't', timeoutMs: 1000 }, async () => null, f, () => {});
  await withRequestId('3f9a1c0b7d2e4a55', () => run({ monitor: 'bazarr', detail: '' }));
  expect(sent['X-Request-ID']).toBe('3f9a1c0b7d2e4a55');
});

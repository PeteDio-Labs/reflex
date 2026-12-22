import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../config.js';
import { withRequestId } from '../utils/requestId.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { ALERT_LOG_MAX_BYTES, alertShortId, recordAlert, redact, standaloneAlertId, stampPost } from './alertLog.js';
import { inputJsonSchema } from 'petedio-mcp-kit';
import { alertTool } from '../lab/tools/alerts.js';

const dirs: string[] = [];
const saved = config.alerts.logPath;
afterEach(() => {
  config.alerts.logPath = saved;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmpLog(): string {
  const d = mkdtempSync(join(tmpdir(), 'alertlog-'));
  dirs.push(d);
  return join(d, 'alert-events.jsonl');
}

describe('alertShortId', () => {
  it('is AL- plus five Crockford characters and stable for a key', () => {
    const id = alertShortId('batch-1');
    expect(id).toMatch(/^AL-[0-9A-HJKMNP-TV-Z]{5}$/);
    expect(alertShortId('batch-1')).toBe(id);
    expect(alertShortId('batch-2')).not.toBe(id);
  });
});

describe('redact', () => {
  it('hides bearer tokens, vault and github tokens, JWTs and password values', () => {
    const out = redact('Bearer abcdefgh12345 hvs.CAESIabcdefghijklmn ghp_abcdefghijklmnop eyJhbGciOiJI.eyJzdWIiOiIx.abcde password=hunter2');
    expect(out).not.toMatch(/abcdefgh12345|CAESI|ghp_abc|eyJhbGci|hunter2/);
  });
  it('also hides access_token=, JSON keys, Basic auth, URL userinfo, legacy Vault tokens and AWS keys', () => {
    const out = redact('access_token=zzz111 client_secret: yyy222 {"password":"xxx333"} Authorization: Basic dXNlcjpwYXNz https://bob:pw444@host/x X-Vault-Token: s.abcdefghijklmnopqrstuv ' + 'AKIA' + 'ABCDEFGHIJKLMNOP');
    expect(out).not.toMatch(/zzz111|yyy222|xxx333|dXNlcjpwYXNz|pw444|abcdefghijklmnopqrstuv|AKIAABCDEF/);
  });
  it('stays fast on a huge probe message and does not redact ordinary words', () => {
    const t = Date.now();
    redact('a'.repeat(200_000));
    redact('token'.repeat(40_000));
    expect(Date.now() - t).toBeLessThan(500);
    expect(redact('Basic connectivity check failed; skipping_validation_now; Invalid token: expired')).toContain('Basic connectivity check failed; skipping_validation_now');
  });
  it('keeps ordinary text', () => {
    expect(redact('connect ECONNREFUSED 192.168.50.223:8200 after 5000 ms')).toBe('connect ECONNREFUSED 192.168.50.223:8200 after 5000 ms');
  });
});

describe('recordAlert and get_alert', () => {
  it('appends one line per event with the request ID, and get_alert finds it by ID', async () => {
    const path = tmpLog();
    config.alerts.logPath = path;
    const id = alertShortId('batch-x');
    withRequestId('req-abcdef12', () => recordAlert('down', id, ['vault'], 'connect refused token=abc123'));
    recordAlert('up', id, ['vault'], '');
    const lines = readFileSync(path, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ id, kind: 'down', monitors: ['vault'], requestId: 'req-abcdef12' });
    expect(lines[0].detail).not.toContain('abc123');

    const tool = alertTool(path);
    const parsed = tool.input.parse({ id: ` ${id.toLowerCase()} ` });
    const res = (await tool.run(parsed)) as { source: string; data: { requestIds: string[]; events: unknown[] } };
    expect(res.data.events).toHaveLength(2);
    expect(res.data.requestIds).toEqual(['req-abcdef12']);
    expect(res.source).toContain('2 log lines');
  });
  it('gives a free-text DM an ID that get_alert finds, with its kind and sender', async () => {
    const path = tmpLog();
    config.alerts.logPath = path;
    const stamp = stampPost('report', 'reports', 'Needs you, 2026-12-11 token=abc123');
    expect(stamp.line).toBe(`-# ref ${stamp.id}`);
    stamp.record();
    const res = (await alertTool(path).run({ id: stamp.id })) as { data: { events: { kind: string; monitors: string[]; detail: string }[] } };
    expect(res.data.events[0]).toMatchObject({ kind: 'report', monitors: ['reports'] });
    expect(res.data.events[0]!.detail).not.toContain('abc123');
  });
  it('errors with what it read for an unknown ID, a bad ID and a missing log', async () => {
    const path = tmpLog();
    config.alerts.logPath = path;
    recordAlert('down', alertShortId('batch-y'), ['a'], '');
    const tool = alertTool(path);
    await expect(tool.run({ id: 'AL-00000' })).rejects.toThrow(/no alert AL-00000 in 1 log lines/);
    await expect(tool.run({ id: 'bad' })).rejects.toThrow(/must look like AL-/);
    await expect(alertTool(`${path}.missing`).run({ id: 'AL-00000' })).rejects.toThrow(/cannot be read/);
  });
});

describe('get_alert reads', () => {
  it('finds an ID in the rotated log and in the I, L, O look-alike spelling', async () => {
    const path = tmpLog();
    config.alerts.logPath = path;
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(`${path}.1`, `${JSON.stringify({ ts: 't', id: 'AL-0A1B2', kind: 'down', monitors: ['x'], detail: '' })}\n`);
    recordAlert('down', 'AL-00000', ['a'], '');
    const res = (await alertTool(path).run({ id: 'al-oAlB2' })) as { data: { events: unknown[] }; source: string };
    expect(res.data.events).toHaveLength(1);
    expect(res.source).toContain('rotated log');
  });
  it('says the rotated log was read when an ID is unknown', async () => {
    const path = tmpLog();
    config.alerts.logPath = path;
    recordAlert('down', 'AL-00000', ['a'], '');
    await expect(alertTool(path).run({ id: 'AL-11111' })).rejects.toThrow(/no rotated log/);
  });
});

describe('file mode', () => {
  it('creates the log group-readable so Pulse can read it', async () => {
    const { statSync } = await import('node:fs');
    const path = tmpLog();
    config.alerts.logPath = path;
    recordAlert('down', 'AL-00000', ['a'], '');
    expect(statSync(path).mode & 0o777).toBe(0o640 & ~process.umask());
  });
});

describe('guarantees', () => {
  it('lists to MCP clients: the input has a JSON schema', () => {
    expect(inputJsonSchema(alertTool('/x').input)).toMatchObject({ type: 'object', required: ['id'] });
  });
  it('never throws when the log cannot be written', () => {
    const d = mkdtempSync(join(tmpdir(), 'alertlog-'));
    dirs.push(d);
    config.alerts.logPath = d; // a directory: appendFileSync fails
    expect(() => recordAlert('down', 'AL-00000', ['a'], undefined as unknown as string)).not.toThrow();
  });
  it('rotates once past the size limit', () => {
    const path = tmpLog();
    config.alerts.logPath = path;
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, 'x'.repeat(ALERT_LOG_MAX_BYTES + 1));
    recordAlert('down', 'AL-00000', ['a'], '');
    expect(readFileSync(`${path}.1`, 'utf8').length).toBe(ALERT_LOG_MAX_BYTES + 1);
    expect(readFileSync(path, 'utf8').trim().split('\n')).toHaveLength(1);
  });
  it('gives two standalone alerts for one monitor different IDs', () => {
    expect(standaloneAlertId('vault')).not.toBe(standaloneAlertId('vault'));
  });
  it('reads a whole first line when the tail starts on a line boundary', async () => {
    const path = tmpLog();
    config.alerts.logPath = path;
    recordAlert('down', 'AL-00000', ['a'], '');
    const tool = alertTool(path);
    const res = (await tool.run({ id: 'AL-00000' })) as { data: { events: unknown[] } };
    expect(res.data.events).toHaveLength(1);
  });
});

describe('get_alert related logs', () => {
  function lokiBody(line: string) {
    return { status: 'success', data: { result: [{ stream: { host: 'pete-bot', unit: 'pete-bot.service', job: 'journald' }, values: [[`${Date.now()}000000`, line]] }] } };
  }
  it('queries Loki for the request ID around the alert time and reports what it read', async () => {
    const path = tmpLog();
    config.alerts.logPath = path;
    withRequestId('req-abcdef12', () => recordAlert('down', 'AL-22222', ['vault'], 'down'));
    let url = '';
    const fetchFn = (async (u: string) => {
      url = u;
      return new Response(JSON.stringify(lokiBody('probe failed Bearer abc.def.ghi request_id=req-abcdef12')));
    }) as unknown as typeof fetch;
    const res = (await alertTool(path, { baseUrl: 'http://loki:3100', fetch: fetchFn }).run({ id: 'AL-22222' })) as { source: string; data: { relatedLogs: { line: string }[] } };
    expect(decodeURIComponent(url).replace(/\+/g, ' ')).toContain('|= "req-abcdef12"');
    expect(res.data.relatedLogs).toHaveLength(1);
    expect(res.data.relatedLogs[0]?.line).not.toContain('abc.def.ghi');
    expect(res.source).toMatch(/related logs: 1 line\(s\) from 1 stream\(s\) for 1 request ID/);
  });
  it('still answers when Loki fails, and says so', async () => {
    const path = tmpLog();
    config.alerts.logPath = path;
    withRequestId('req-abcdef12', () => recordAlert('down', 'AL-33333', ['vault'], 'down'));
    const fetchFn = (async () => new Response('x', { status: 500 })) as unknown as typeof fetch;
    const res = (await alertTool(path, { baseUrl: 'http://loki:3100', fetch: fetchFn }).run({ id: 'AL-33333' })) as { source: string; data: { events: unknown[]; relatedLogs: unknown[] } };
    expect(res.data.events).toHaveLength(1);
    expect(res.data.relatedLogs).toEqual([]);
    expect(res.source).toContain('Loki query failed');
  });
  it('says not queried when Loki is unset', async () => {
    const path = tmpLog();
    config.alerts.logPath = path;
    withRequestId('req-abcdef12', () => recordAlert('down', 'AL-44444', ['vault'], 'down'));
    const res = (await alertTool(path).run({ id: 'AL-44444' })) as { source: string };
    expect(res.source).toContain('LAB_LOKI_URL is unset');
  });
});

describe('get_alert related logs guards', () => {
  it('sends no query for a request ID that is not shaped like pete-bot\'s own', async () => {
    const path = tmpLog();
    config.alerts.logPath = path;
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ ts: new Date().toISOString(), id: 'AL-55555', kind: 'down', monitors: ['x'], detail: '', requestId: 'x"} |= "' })}\n`);
    let called = false;
    const fetchFn = (async () => {
      called = true;
      return new Response('{}');
    }) as unknown as typeof fetch;
    const res = (await alertTool(path, { baseUrl: 'http://loki:3100', fetch: fetchFn }).run({ id: 'AL-55555' })) as { source: string };
    expect(called).toBe(false);
    expect(res.source).toContain('no request ID');
  });
});

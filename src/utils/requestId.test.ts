import { describe, expect, test } from 'bun:test';
import { acceptRequestId, currentRequestId, newRequestId, requestIdHeaders, requestIdMiddleware, withRequestId } from './requestId.js';

describe('request id', () => {
  test('makes a 16-hex id', () => {
    expect(newRequestId()).toMatch(/^[0-9a-f]{16}$/);
  });
  test('keeps a safe inbound id', () => {
    expect(acceptRequestId('abc12345-def')).toBe('abc12345-def');
  });
  test('replaces unsafe, short, long and non-string ids', () => {
    for (const bad of ['a b c d e f g h', 'short', 'x'.repeat(65), 'id\nforged line', undefined, 42]) {
      expect(acceptRequestId(bad)).toMatch(/^[0-9a-f]{16}$/);
    }
  });
  test('accepts 8 to 64 characters and rejects 7 and 65', () => {
    expect(acceptRequestId('a'.repeat(8))).toBe('a'.repeat(8));
    expect(acceptRequestId('a'.repeat(64))).toBe('a'.repeat(64));
    expect(acceptRequestId('a'.repeat(7))).not.toBe('a'.repeat(7));
    expect(acceptRequestId('a'.repeat(65))).not.toBe('a'.repeat(65));
  });
  test('rejects a duplicated header value', () => {
    expect(acceptRequestId('abc12345, def67890')).toMatch(/^[0-9a-f]{16}$/);
  });
  test('scopes the id and forwards it in headers', () => {
    expect(currentRequestId()).toBeUndefined();
    expect(requestIdHeaders()).toEqual({});
    withRequestId('abc12345', () => {
      expect(currentRequestId()).toBe('abc12345');
      expect(requestIdHeaders()).toEqual({ 'X-Request-ID': 'abc12345' });
    });
  });
  test('middleware echoes the id and scopes next()', () => {
    const headers: Record<string, string> = {};
    let seen: string | undefined;
    const req = { header: () => 'inbound-id-1' } as never;
    const res = { setHeader: (k: string, v: string) => { headers[k] = v; } } as never;
    requestIdMiddleware(req, res, () => { seen = currentRequestId(); });
    expect(seen).toBe('inbound-id-1');
    expect(headers['X-Request-ID']).toBe('inbound-id-1');
  });
});

describe('request id in logs', () => {
  test('a logger line inside a scope carries request_id, including after an await', async () => {
    const { Logger, LogLevel } = await import('./logger.js');
    const lines: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: string | Uint8Array) => { lines.push(String(c)); return true; }) as typeof process.stdout.write;
    try {
      const log = new Logger(LogLevel.INFO).child('t');
      await withRequestId('scoped-id-1', async () => {
        await new Promise((r) => setTimeout(r, 1));
        log.info('inside');
      });
      log.info('outside');
    } finally {
      process.stdout.write = orig;
    }
    const inside = lines.find((l) => l.includes('inside'));
    const outside = lines.find((l) => l.includes('outside'));
    expect(inside).toContain('"request_id":"scoped-id-1"');
    expect(outside).not.toContain('request_id');
  });
});

describe('gatewayTraceHeaders', () => {
  test('sends the scoped request ID as both X-Request-ID and x-trace-id', async () => {
    const { gatewayTraceHeaders, withRequestId } = await import('./requestId.js');
    const h = withRequestId('abcd1234ef', () => gatewayTraceHeaders());
    expect(h).toEqual({ 'X-Request-ID': 'abcd1234ef', 'x-trace-id': 'abcd1234ef' });
    const g = gatewayTraceHeaders();
    expect(g['x-trace-id']).toBe(g['X-Request-ID']);
    expect(g['x-trace-id']).toMatch(/^[0-9a-f]{16}$/);
  });
});

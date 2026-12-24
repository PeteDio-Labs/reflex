import { describe, expect, test } from 'bun:test';
import { listJobsTool } from './jobs.js';

function tool(status: number, body: unknown) {
  const seen: Array<{ url: string; auth: string | null }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    seen.push({ url, auth: new Headers(init?.headers).get('authorization') });
    return Response.json(body, { status });
  }) as unknown as typeof fetch;
  return { seen, t: listJobsTool({ url: 'http://127.0.0.1:3015/v1/jobs', token: 'ask', fetch: fetchImpl }) };
}

const jobs = [
  { id: 2, pet: 'PET-1258', state: 'failed' },
  { id: 1, pet: 'PET-9', state: 'succeeded' },
];

describe('list_lab_jobs', () => {
  test('sends the bearer and the state and PET filters', async () => {
    const { seen, t } = tool(200, { readAt: 'x', lastError: null, matched: 1, counts: {}, jobs: [jobs[0]] });
    const out = await t.run(t.input.parse({ state: ['failed'], pet: 'PET-1258', limit: 5 }));
    expect(seen[0]!.auth).toBe('Bearer ask');
    expect(seen[0]!.url).toContain('state=failed');
    expect(seen[0]!.url).toContain('pet=PET-1258');
    expect(seen[0]!.url).toContain('limit=5');
    expect((out.data as { jobs: unknown[]; matched: number }).jobs).toEqual([jobs[0]]);
    expect((out.data as { matched: number }).matched).toBe(1);
    expect(out.source).toContain('read from GitHub at x');
  });

  test('a refusal from Reflex is an error, never an empty list', async () => {
    const { t } = tool(503, { error: 'tracker_unread', detail: 'not read yet' });
    await expect(t.run(t.input.parse({}))).rejects.toThrow('HTTP 503: tracker_unread not read yet');
  });

  test('refuses a PET key that is not one', () => {
    const { t } = tool(200, {});
    expect(() => t.input.parse({ pet: 'rm -rf' })).toThrow();
  });
});

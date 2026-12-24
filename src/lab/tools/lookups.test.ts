import { describe, expect, it } from 'bun:test';
import { ChangesFile, lookupHandler, NeedsFile } from '../../server/routes/lookups.js';
import { changeProgressTool, needsTool } from './lookups.js';
import { callTool } from './types.js';

const NOW = Date.parse('2026-12-24T21:00:00Z');
const RUN = 'https://github.com/PeteDio-Labs/petedio-iac/actions/runs/';
const head = { updated: '2026-12-24T20:55:00Z', mirror_read_at: '2026-12-24T20:50:00Z', coverage: 'read all' };
const item = (step: string | null, kind: string, link: string) => ({ order: 1, step, what: `do ${link.slice(-3)}`, kind, pets: ['PET-1'], changes: ['CHG-0001'], link, check: 'x' });
const needs = NeedsFile.parse({ ...head, items: [item(null, 'tap', `${RUN}111`), item('seed', 'host', 'https://x.test/abc')], done: [] });
const changes = ChangesFile.parse({
  ...head,
  changes: [
    { id: 'CHG-0001', title: 't', idea_by: 'claude', state: 'in progress', percent: 50, done: 1, total: 2, live: 0, merged: 0, parked: [], waits_on: [`tap ${RUN}111`], left: ['PET-1'], epics: [], tickets: [{ id: 'PET-1', state: 'Todo', name: 'n' }], prs: [], applies: 'not read' },
    { id: 'CHG-0002', title: 'u', idea_by: 'pedro', state: 'closed', percent: 100, done: 1, total: 1, live: 0, merged: 0, parked: [], waits_on: [], left: [], epics: [], tickets: [], prs: [], applies: 'not read' },
  ],
});
const waiting = [{ url: `${RUN}222`, change: 'CHG-0001', pet: 'PET-1', title: 'lab-action keys' }];

function reflex(jobs: { status: number; body: unknown }, now = NOW) {
  const fetchImpl = (async (url: string) => {
    const path = new URL(url).pathname;
    if (path === '/v1/jobs') return new Response(JSON.stringify(jobs.body), { status: jobs.status });
    return new Response(JSON.stringify(path === '/v1/needs' ? needs : changes));
  }) as unknown as typeof fetch;
  return { trackerUrl: 'http://reflex.test/v1/tracker', token: 't', fetch: fetchImpl, now: () => now };
}
const data = async (r: ReturnType<typeof callTool>) => {
  const out = await r;
  expect(out.ok).toBe(true);
  return JSON.parse((out as { text: string }).text).data;
};

describe('list_needs', () => {
  it('drops a tap that no longer waits and leads with one that does', async () => {
    const d = await data(callTool(needsTool(reflex({ status: 200, body: { jobs: waiting, lastError: null } })), {}));
    expect(d.items.map((i: { link: string }) => i.link)).toEqual([`${RUN}222`, 'https://x.test/abc']);
    expect(d.done).toEqual([{ id: `${RUN}111`, why: 'the run no longer waits at a tap' }]);
    expect(d.stale).toBe(false);
  });

  it('lists a run once when a written tap step covers its ticket', async () => {
    needs.items.push(item('strike', 'tap', 'https://x.test/def'));
    const d = await data(callTool(needsTool(reflex({ status: 200, body: { jobs: waiting } })), {}));
    needs.items.pop();
    expect(d.items.map((i: { step: string | null }) => i.step)).toEqual(['seed', 'strike']);
    expect(d.items[1].ready_run).toBe(`${RUN}222`);
  });

  it('keeps a push run on its own line, never as the run a written step waits for', async () => {
    needs.items.push(item('strike', 'tap', 'https://x.test/def'));
    const pushed = waiting.map((r) => ({ ...r, event: 'push' }));
    const d = await data(callTool(needsTool(reflex({ status: 200, body: { jobs: pushed } })), {}));
    needs.items.pop();
    expect(d.items.map((i: { link: string }) => i.link)).toEqual([`${RUN}222`, 'https://x.test/abc', 'https://x.test/def']);
    expect(d.items[2].ready_run).toBeUndefined();
  });

  it('keeps every tap and says so when the job list cannot be read', async () => {
    const d = await data(callTool(needsTool(reflex({ status: 503, body: { error: 'tracker_off' } }, NOW + 3_600_000)), {}));
    expect(d.items).toHaveLength(2);
    expect(d.taps).toContain('taps not read live');
    expect(d.stale).toBe(true);
  });

  it('does not trust a job list whose last pass failed', async () => {
    const d = await data(callTool(needsTool(reflex({ status: 200, body: { jobs: [], lastError: 'HTTP 502' } })), {}));
    expect(d.done_count).toBe(0);
  });
});

describe('change_progress', () => {
  it('hides closed changes and replaces an old tap with the live one', async () => {
    const d = await data(callTool(changeProgressTool(reflex({ status: 200, body: { jobs: waiting } })), {}));
    expect(d.closed_hidden).toBe(1);
    expect(d.changes[0].waits_on).toEqual([`tap ${RUN}222`]);
  });

  it('gives one change with its tickets, and refuses one it did not read', async () => {
    const tool = changeProgressTool(reflex({ status: 200, body: { jobs: [] } }));
    const d = await data(callTool(tool, { change: 'CHG-0001' }));
    expect(d.change.tickets).toHaveLength(1);
    expect(d.change.waits_on).toEqual(['unknown']);
    expect((await callTool(tool, { change: 'CHG-0099' })).ok).toBe(false);
  });
});

describe('GET /v1/needs', () => {
  const call = async (text: string | null, bearer = 'Bearer t') => {
    const out = { status: 200, body: {} as Record<string, unknown> };
    const res = { status(c: number) { out.status = c; return this; }, json(b: Record<string, unknown>) { out.body = b; } };
    await lookupHandler('tracker/needs.json', NeedsFile, () => async () => text, () => 't')({ header: () => bearer } as never, res as never);
    return out;
  };

  it('serves the file, and reads a missing or misshapen one as an error', async () => {
    expect((await call(JSON.stringify(needs))).status).toBe(200);
    expect((await call(null)).status).toBe(502);
    expect((await call('{"items":[]}')).status).toBe(502);
    expect((await call(JSON.stringify(needs), 'Bearer no')).status).toBe(401);
  });
});

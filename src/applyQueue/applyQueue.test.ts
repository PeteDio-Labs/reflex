import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyQueueStatePath } from './index.js';
import { parseQueues } from './queue.js';
import { journalReport } from './report.js';
import { ApplyQueueRunner } from './runner.js';

const step = (target: string, pet = 'PET-1248') => ({ target, pet });
const file = (queues: unknown[]) => JSON.stringify({ queues });
const A = 'services/configure-a.yml';
const B = 'services/configure-b.yml';
const one = [{ id: 'q1', change: 'CHG-0028', steps: [step(A), step(B)] }];

interface Run {
  id: number;
  html_url: string;
  status: string;
  conclusion: string | null;
  display_title: string;
}

function world(queues: unknown[] = one) {
  const w = {
    text: file(queues),
    queueStatus: 200,
    dispatchStatus: 204,
    creates: true,
    notifyFails: false,
    now: 0,
    afterList: (_status: string): void => {},
    others: [] as Array<{ id: number; html_url: string; status: string; path: string; display_title: string }>,
    sent: [] as string[],
    reported: [] as string[],
    journalDown: false,
    dispatched: [] as Array<Record<string, string>>,
    runs: [] as Run[],
    statePath: join(mkdtempSync(join(tmpdir(), 'aq-')), 'state.json'),
  };
  let n = 0;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    if (url === 'queue') return new Response(w.text, { status: w.queueStatus });
    if (url.endsWith('/dispatches')) {
      const i = (JSON.parse(String(init!.body)) as { inputs: Record<string, string> }).inputs;
      w.dispatched.push(i);
      if (w.creates) {
        const id = w.runs.length + 1;
        w.runs.push({ id, html_url: `u/${id}`, status: 'queued', conclusion: null, display_title: `lab-action playbook_apply ${i.target} [${i.change_id} ${i.pet} ${i.request_id}]` });
      }
      return new Response(null, { status: w.dispatchStatus });
    }
    const status = /\/actions\/runs\?status=(\w+)/.exec(url)?.[1];
    if (status) {
      const runs = w.others.filter((o) => o.status === status);
      w.afterList(status);
      return Response.json({ workflow_runs: runs });
    }
    const id = /\/actions\/runs\/(\d+)$/.exec(url)?.[1];
    if (id && !w.runs[Number(id) - 1]) return new Response(null, { status: 404 });
    return Response.json(id ? w.runs[Number(id) - 1] : { workflow_runs: w.runs });
  }) as unknown as typeof fetch;
  const make = () =>
    new ApplyQueueRunner({
      settings: { repo: 'o/r', workflow: 'lab-action.yml', queueUrl: 'queue', statePath: w.statePath },
      token: async () => 't',
      notify: async (t) => {
        if (w.notifyFails) throw new Error('discord down');
        w.sent.push(t);
      },
      report: async (t) => {
        if (w.journalDown) return false;
        w.reported.push(t);
        return true;
      },
      log: { info: () => {}, error: () => {} },
      fetchImpl,
      now: () => w.now,
      nonce: () => `${++n}`,
    });
  const end = (i: number, conclusion: string) => Object.assign(w.runs[i]!, { status: 'completed', conclusion });
  return { w, make, end };
}

describe('apply queue runner', () => {
  test('starts one step, asks for a tap only when the run waits, then starts the next', async () => {
    const { w, make, end } = world();
    const r = make();
    await r.tick();
    expect(w.dispatched).toEqual([{ action: 'playbook_apply', target: A, args: '', change_id: 'CHG-0028', pet: 'PET-1248', request_id: 'q1' }]);
    await r.tick();
    expect(w.sent).toEqual([]);
    w.runs[0]!.status = 'waiting';
    await r.tick();
    await r.tick();
    expect(w.sent).toEqual([`Tap needed: ${A} for CHG-0028 PET-1248 (queue q1)\nu/1`]);
    end(0, 'success');
    await r.tick();
    expect(w.dispatched.map((d) => d.target)).toEqual([A, B]);
    end(1, 'success');
    await r.tick();
    await r.tick();
    expect(w.dispatched.length).toBe(2);
  });

  test('a restart remembers what it started', async () => {
    const { w, make } = world();
    await make().tick();
    await make().tick();
    expect(w.dispatched.length).toBe(1);
  });

  test('a failed run halts its queue, and the next queue still runs', async () => {
    const two = [...one, { id: 'q2', change: 'solo', steps: [step(B, 'PET-2')] }];
    const { w, make, end } = world(two);
    const r = make();
    await r.tick();
    end(0, 'cancelled');
    await r.tick();
    expect(w.sent).toEqual([]);
    expect(w.reported).toEqual([`Apply queue halted: ${A} for CHG-0028 PET-1248 (queue q1)\nthe run ended cancelled\nrun 1`]);
    await r.tick();
    await r.tick();
    expect(w.dispatched.map((d) => d.pet)).toEqual(['PET-1248', 'PET-2']);
  });

  test('a report that is not written is tried again, and does not stop the next queue', async () => {
    const two = [...one, { id: 'q2', change: 'solo', steps: [step(B, 'PET-2')] }];
    const { w, make, end } = world(two);
    const r = make();
    await r.tick();
    end(0, 'failure');
    w.journalDown = true;
    await r.tick();
    expect(w.dispatched.length).toBe(2);
    w.journalDown = false;
    await r.tick();
    await r.tick();
    expect(w.reported.length).toBe(1);
    expect(w.sent).toEqual([]);
  });

  test('a refused start halts, and a lost one is never sent twice', async () => {
    const refused = world();
    refused.w.dispatchStatus = 422;
    refused.w.creates = false;
    await refused.make().tick();
    expect(refused.w.reported[0]).toContain('HTTP 422');

    const lost = world();
    lost.w.dispatchStatus = 502;
    lost.w.creates = false;
    const r = lost.make();
    await r.tick();
    await r.tick();
    lost.w.now = 11 * 60_000;
    await r.tick();
    expect(lost.w.dispatched.length).toBe(1);
    expect(lost.w.reported[0]).toContain('never appeared');
  });

  test('an unreadable or bad queue file starts nothing', async () => {
    const down = world();
    down.w.queueStatus = 500;
    await expect(down.make().tick()).rejects.toThrow('HTTP 500');
    const bad = world([{ id: 'q1', change: 'CHG-0028', steps: [step('../x.yml')] }]);
    await expect(bad.make().tick()).rejects.toThrow('bad step');
    const none = world();
    none.w.queueStatus = 404;
    await none.make().tick();
    expect([...down.w.dispatched, ...bad.w.dispatched, ...none.w.dispatched]).toEqual([]);
  });

  test('an edit to the file never starts a second apply beside one in flight', async () => {
    const { w, make, end } = world();
    const r = make();
    await r.tick();
    w.text = file([{ id: 'urgent', change: 'solo', steps: [step(B, 'PET-9')] }]);
    await r.tick();
    expect(w.dispatched.length).toBe(1);
    end(0, 'success');
    await r.tick();
    expect(w.dispatched.map((d) => d.pet)).toEqual(['PET-1248', 'PET-9']);
  });

  test('a halted queue stays halted when its failed step is edited away', async () => {
    const { w, make, end } = world();
    const r = make();
    await r.tick();
    end(0, 'failure');
    await r.tick();
    w.text = file([{ id: 'q1', change: 'CHG-0028', steps: [step(B)] }]);
    await r.tick();
    expect(w.dispatched.length).toBe(1);
  });

  test('a deleted run halts its queue', async () => {
    const { w, make } = world();
    const r = make();
    await r.tick();
    await r.tick();
    w.runs.length = 0;
    await r.tick();
    expect(w.reported[0]).toContain('deleted');
  });

  test('a queue still in the file is never forgotten, whatever state holds', async () => {
    const { w, make, end } = world([{ id: 'constructor', change: 'solo', steps: [step(A)] }]);
    const old = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`old-${i}`, {}]));
    writeFileSync(w.statePath, JSON.stringify(old));
    const r = make();
    await r.tick();
    end(0, 'success');
    await r.tick();
    await r.tick();
    expect(w.dispatched.length).toBe(1);
  });

  test('a pass that keeps failing is reported once', async () => {
    const { w, make } = world();
    w.queueStatus = 500;
    const r = make();
    await expect(r.tick()).rejects.toThrow();
    expect(w.reported).toEqual([]);
    w.now = 11 * 60_000;
    await expect(r.tick()).rejects.toThrow();
    await expect(r.tick()).rejects.toThrow();
    expect(w.reported).toEqual(['Apply queue is stuck: the queue file answered HTTP 500']);
  });

  test('errors that keep changing still count as stuck', async () => {
    const { w, make } = world();
    const r = make();
    w.queueStatus = 502;
    await expect(r.tick()).rejects.toThrow();
    w.now = 11 * 60_000;
    w.queueStatus = 503;
    await expect(r.tick()).rejects.toThrow();
    expect(w.reported.length).toBe(1);
  });

  const other = (status: string, title = 'lab-action playbook_apply x/y.yml [solo PET-1 ]', path = '.github/workflows/lab-action.yml') => ({ id: 99, html_url: 'u/99', status, path, display_title: title });

  for (const status of ['queued', 'in_progress']) {
    test(`it starts nothing while another apply is ${status}`, async () => {
      const { w, make } = world();
      const r = make();
      w.others = [other(status)];
      await r.tick();
      expect(w.dispatched).toEqual([]);
      w.others = [];
      await r.tick();
      expect(w.dispatched.length).toBe(1);
    });
  }

  for (const status of ['waiting', 'pending']) {
    test(`another target's ${status} run holds nothing`, async () => {
      const { w, make } = world();
      w.others = [other(status)];
      await make().tick();
      expect(w.dispatched.length).toBe(1);
    });

    test(`a ${status} run for the same target skips its queue, never a second run beside it`, async () => {
      const { w, make } = world([...one, { id: 'q2', change: 'solo', steps: [step(B, 'PET-2')] }]);
      w.others = [other(status, `lab-action playbook_apply ${A} [solo PET-1 ]`)];
      await make().tick();
      expect(w.dispatched.map((d) => d.pet)).toEqual(['PET-2']);
    });
  }

  test('a run at its tap holds only its own queue, and holds everything once tapped', async () => {
    const C = 'services/configure-c.yml';
    const { w, make, end } = world([...one, { id: 'q2', change: 'solo', steps: [step(C, 'PET-2')] }, { id: 'q3', change: 'solo', steps: [step(B, 'PET-3')] }]);
    const r = make();
    await r.tick();
    w.runs[0]!.status = 'waiting';
    await r.tick();
    expect(w.dispatched.map((d) => d.target)).toEqual([A, C]);
    // Tapped: it runs, so nothing else starts, even after the second run ends.
    w.runs[0]!.status = 'in_progress';
    end(1, 'success');
    await r.tick();
    expect(w.dispatched.length).toBe(2);
    end(0, 'success');
    await r.tick();
    expect(w.dispatched.map((d) => d.target)).toEqual([A, C, B]);
  });

  test('an edit to a queue never overtakes its own waiting step', async () => {
    const { w, make } = world();
    const r = make();
    await r.tick();
    w.runs[0]!.status = 'waiting';
    w.text = file([{ id: 'q1', change: 'CHG-0028', steps: [step(B), step(A)] }]);
    await r.tick();
    expect(w.dispatched.length).toBe(1);
  });

  test('a shared-group target waits for any run of that group', async () => {
    const shared = 'base/patch-guests.yml';
    const { w, make } = world([{ id: 'q1', change: 'solo', steps: [{ target: shared, pet: 'PET-1', args: 'batch=apps' }] }]);
    w.others = [other('waiting', 'aws-apply', '.github/workflows/aws-apply.yml')];
    const r = make();
    await r.tick();
    expect(w.dispatched).toEqual([]);
    w.others = [other('waiting')];
    await r.tick();
    expect(w.dispatched.length).toBe(1);
  });

  test('our own run held pending behind a tap is told after 30 minutes', async () => {
    const { w, make } = world();
    const r = make();
    await r.tick();
    w.runs[0]!.status = 'pending';
    w.others = [other('waiting')];
    await r.tick();
    expect(w.sent).toEqual([]);
    w.others = [other('waiting', 'aws-apply', '.github/workflows/aws-apply.yml')];
    await r.tick();
    w.now = 31 * 60_000;
    await r.tick();
    expect(w.sent).toEqual(['Apply queue is waiting behind another run. Tap or cancel it:\nu/99']);
  });

  test('two queues never have the same target waiting twice', async () => {
    const { w, make } = world([...one, { id: 'q2', change: 'solo', steps: [step(A, 'PET-2')] }]);
    const r = make();
    await r.tick();
    w.runs[0]!.status = 'waiting';
    w.others = [{ ...w.runs[0]!, path: '.github/workflows/lab-action.yml' }];
    await r.tick();
    expect(w.dispatched.length).toBe(1);
  });

  test('a run tapped between two reads is still seen', async () => {
    const { w, make } = world();
    w.others = [other('waiting')];
    w.afterList = (status) => {
      if (status === 'waiting') w.others = [other('queued')];
    };
    await make().tick();
    expect(w.dispatched).toEqual([]);
  });

  test('a check, or a workflow outside lab-write, does not hold the queue', async () => {
    const { w, make } = world();
    w.others = [other('in_progress', 'lab-action playbook_check x/y.yml [solo PET-1]'), other('waiting', 'terraform', '.github/workflows/terraform.yml')];
    await make().tick();
    expect(w.dispatched.length).toBe(1);
  });

  test('a long hold is told once, with the run to check or cancel', async () => {
    const { w, make } = world();
    const r = make();
    w.others = [other('in_progress', 'aws-apply', '.github/workflows/aws-apply.yml')];
    await r.tick();
    expect(w.sent).toEqual([]);
    w.now = 31 * 60_000;
    await r.tick();
    await r.tick();
    expect(w.sent).toEqual(['Apply queue is waiting behind another run. Check or cancel it:\nu/99']);
  });

  test('the journal report writes under the apply-queue tag, and says when it could not', async () => {
    const bodies: string[] = [];
    let status = 200;
    const f = (async (_u: string, init?: RequestInit) => {
      bodies.push(String(init!.body));
      return new Response(null, { status });
    }) as unknown as typeof fetch;
    const report = journalReport({ baseUrl: 'http://j', token: 't', fetch: f, log: { error: () => {} } });
    expect(await report('x')).toBe(true);
    expect(JSON.parse(bodies[0]!)).toEqual({ text: 'x', tags: ['apply-queue'] });
    status = 500;
    expect(await report('x')).toBe(false);
    status = 401;
    expect(await report('x')).toBe(false);
    status = 422;
    expect(await report('x')).toBe(true);
    expect(await journalReport({ baseUrl: '', token: '', log: { error: () => {} } })('x')).toBe(true);
  });

  test('ids start with a letter, and a patch step needs a batch', () => {
    expect(() => parseQueues(file([{ id: '7', change: 'solo', steps: [step(A)] }]))).toThrow('bad "id"');
    expect(() => parseQueues(file([{ id: 'q', change: 'solo', steps: [step('base/patch-guests.yml')] }]))).toThrow('needs a batch');
  });

  test('a broken state file refuses to start', () => {
    const { w, make } = world();
    writeFileSync(w.statePath, '{');
    expect(make).toThrow();
  });

  test('the file parser refuses doubles, and the state path follows the windows file', () => {
    expect(() => parseQueues(file([one[0], one[0]]))).toThrow('twice');
    expect(() => parseQueues(file([{ id: 'q', change: 'solo', steps: [step(A), step(A)] }]))).toThrow('twice');
    expect(applyQueueStatePath({ WINDOWS_STATE_PATH: '/var/lib/pete-bot/windows.json' })).toBe('/var/lib/pete-bot/apply-queue.json');
    expect(applyQueueStatePath({})).toBe('');
  });
});

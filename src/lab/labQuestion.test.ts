/** A question naming a guest or an alert is read by code, and a security question never gets a verdict (2026-12-28). */
import { describe, expect, it, vi } from 'bun:test';
import { z } from 'zod';
import type { CallModel } from './agent.js';
import { labSubject, NO_VERDICT, readSubject, subjectAnswer } from './labQuestion.js';
import { createLabHandler } from './server.js';
import type { LabTool } from './tools/index.js';

const ASKED = 'What is the problem with the lxc 251 am I being hacked?';
const NOW = Date.parse('2026-12-28T08:20:00Z');

const tool = (name: string, data: unknown): LabTool => ({ name, description: name, input: z.object({}).passthrough(), run: vi.fn(async () => ({ source: name, data })) });
const tools = () => ({
  getGuest: tool('get_guest', { vmid: 251, name: 'code-ide-251', node: 'pve03', status: 'running', uptimeSec: 7200, cpus: 4, memMiB: 900, maxMemMiB: 4096 }),
  getAlert: tool('get_alert', { events: [{ ts: '2026-12-28T08:00:00Z', kind: 'notify', detail: 'High CPU on code-ide-251' }] }),
  listPosts: tool('list_posts', {
    events: [
      { ts: '2026-12-28T08:00:00Z', id: 'AL-0H085', kind: 'notify', detail: 'High CPU on code-ide-251' },
      { ts: '2026-12-28T07:00:00Z', id: 'AL-11111', kind: 'down', detail: 'plex down, 251 MB free' },
      { ts: '2026-12-20T07:00:00Z', id: 'AL-22222', kind: 'down', detail: 'code-ide-251 down' },
    ],
  }),
});

describe('labSubject', () => {
  it('finds the guest and the security question in what Pedro asked', () => {
    expect(labSubject(ASKED)).toEqual({ vmids: [251], alertIds: [], security: true });
  });
  it('finds a guest and an alert ID without a security word', () => {
    expect(labSubject('why is CT-110 slow? al-0h085')).toEqual({ vmids: [110], alertIds: ['AL-0H085'], security: false });
  });
  it('finds a guest by its own name', () => {
    expect(labSubject('is there a miner on code-ide-251')).toEqual({ vmids: [251], alertIds: [], security: true });
  });
  it.each(['is lxc 251 safe?', 'lxc 251 virus?', 'is lxc 251 infected', 'any intrusions on lxc 251', 'is my 251 compromised', 'is 251 hacked?', 'is code-ide-251 safe?'])('reads guest 251 for "%s"', (q) => {
    expect(labSubject(q)).toEqual({ vmids: [251], alertIds: [], security: true });
  });
  it.each(['is pve03 hacked?', 'is plex compromised?', 'has someone hacked my lab', 'did someone break in?', 'am I being hacked?'])('treats "%s" as a security question with nothing named', (q) => {
    expect(labSubject(q)).toEqual({ vmids: [], alertIds: [], security: true });
  });
  it.each(['is it compromised?', 'so is it safe?'])('takes "%s" as a follow-up', (q) => {
    expect(labSubject(q, [{ role: 'user', content: 'what is up with lxc 251' }])).toEqual({ vmids: [251], alertIds: [], security: true });
  });
  it.each(['get status of LXC 251', 'get details for AL-0H085', 'find lxc 251'])('reads the subject of "%s"', (q) => {
    expect(labSubject(q)).not.toBeNull();
  });
  it('takes the guest from the earlier question for a follow-up', () => {
    expect(labSubject('so am I being hacked?', [{ role: 'user', content: 'what is lxc 251 doing' }])).toEqual({ vmids: [251], alertIds: [], security: true });
  });
  it.each(['download the movie Hackers', 'why is Survivor stuck', 'grab season 2 of Mr Robot', 'is Breach in the library', 'get 9-1-1 season 101', 'find Fahrenheit-451', 'am I missing episodes of Attack on Titan', 'have I got all of Attack on Titan?', 'have we got the movie Broken Arrow', 'was I able to get 2 Broke Girls', 'get the-100', 'is Love-Island-101 in the library', 'where is Al-Bundy', 'is it safe to delete season 1'])('leaves "%s" to the media assistant', (q) => {
    expect(labSubject(q)).toBeNull();
  });
});

describe('the security answer', () => {
  it('names what was read and what was not, and gives no verdict', async () => {
    const subject = labSubject(ASKED)!;
    const text = subjectAnswer(subject, await readSubject(subject, tools(), () => NOW));
    expect(text.startsWith(NO_VERDICT)).toBe(true);
    expect(text).toContain('Guest 251 (code-ide-251): running on pve03');
    expect(text).toContain('AL-0H085');
    expect(text).not.toContain('AL-11111'); // "251 MB" is not the guest
    expect(text).not.toContain('AL-22222'); // older than a day
    expect(text).toContain('Not checked: processes, network connections, logins, files and logs inside guest 251 code-ide-251.');
  });
  it('says a read failed instead of leaving it out', async () => {
    const subject = labSubject(ASKED)!;
    const reads = await readSubject(subject, {}, () => NOW);
    const text = subjectAnswer(subject, reads);
    expect(text).toContain('I could not read guest 251');
    expect(text).toContain('I could not read the recent alerts');
    expect(reads.toolCalls.every((t) => !t.ok)).toBe(true);
  });
  it('quotes alert text with no live link, and skips a button answer', async () => {
    const t = tools();
    t.getAlert = tool('get_alert', { events: [{ ts: '2026-12-28T08:00:00Z', kind: 'hub', detail: 'code-ide-251 [ok](https://x.example) @everyone' }, { ts: '2026-12-28T08:01:00Z', kind: 'answer', detail: 'ack' }] });
    const reads = await readSubject({ vmids: [], alertIds: ['AL-0H085'], security: false }, t, () => NOW);
    expect(reads.lines[0]).toContain('says "code-ide-251 ok(https:\u200b//x.example) @\u200beveryone"');
    expect(reads.guests).toEqual(['guest 251 code-ide-251']);
  });
  it('still finds the alert when the guest cannot be read', async () => {
    const { listPosts } = tools();
    const reads = await readSubject({ vmids: [251], alertIds: [], security: true }, { listPosts }, () => NOW);
    expect(reads.lines.join('\n')).toContain('AL-0H085');
  });
  it('ranks alerts by their latest event, not their first', async () => {
    const at = (h: number, id: string) => ({ ts: `2026-12-28T0${h}:00:00Z`, id, kind: 'down', detail: `${id} code-ide-251` });
    const t = tools();
    t.listPosts = tool('list_posts', { events: [at(7, 'AL-AAAA1'), at(6, 'AL-BBBB1'), at(5, 'AL-CCCC1'), at(4, 'AL-DDDD1'), at(2, 'AL-AAAA1')] });
    const text = (await readSubject({ vmids: [251], alertIds: [], security: true }, t, () => NOW)).lines.join('\n');
    expect(text).toContain('AL-AAAA1');
    expect(text).not.toContain('AL-DDDD1');
  });
  it('shows the recovery of an alert, not the old down line', async () => {
    const t = tools();
    t.listPosts = tool('list_posts', { events: [{ ts: '2026-12-28T07:05:00Z', id: 'AL-DOWN1', kind: 'up', detail: '200 OK' }, { ts: '2026-12-28T07:00:00Z', id: 'AL-DOWN1', kind: 'down', detail: 'plex refused' }] });
    const text = (await readSubject({ vmids: [], alertIds: [], security: true }, t, () => NOW)).lines.join('\n');
    expect(text).toContain('200 OK');
    expect(text).not.toContain('plex refused');
  });
  it('says how far back it searched when that is less than a day', async () => {
    const t = tools();
    t.listPosts = tool('list_posts', { events: [{ ts: '2026-12-28T07:00:00Z', id: 'AL-1', kind: 'down', detail: 'plex' }] });
    const text = (await readSubject({ vmids: [251], alertIds: [], security: true }, t, () => NOW)).lines.join('\n');
    expect(text).toContain('in the entries I searched');
    expect(text).toContain('only goes back to');
  });
  it('claims no time window when no line has a readable time', async () => {
    const t = tools();
    t.listPosts = tool('list_posts', { events: [] });
    const text = (await readSubject({ vmids: [251], alertIds: [], security: true }, t, () => NOW)).lines.join('\n');
    expect(text).not.toContain('in the last 24 hours');
    expect(text).toContain('could not tell how far back');
  });
  it('shows the config when the question asks about it', async () => {
    const t = tools();
    t.getGuest = tool('get_guest', { name: 'code-ide-251', config: { mp0: '/data' } });
    expect((await readSubject({ vmids: [251], alertIds: [], security: false }, t, () => NOW, true)).lines.join('\n')).toContain('mp0: /data');
  });
  it('reads the guest an alert ID names', async () => {
    const t = tools();
    const reads = await readSubject({ vmids: [], alertIds: ['AL-0H085'], security: true }, t, () => NOW);
    expect(t.getGuest.run).toHaveBeenCalledWith({ vmid: 251 });
    expect(reads.guests).toEqual(['guest 251 code-ide-251']);
  });
});

describe('POST /v1/media/ask', () => {
  const ASK = 'a'.repeat(40);
  const post = (handler: (r: Request) => Promise<Response>, question: string) =>
    handler(new Request('http://x/v1/media/ask', { method: 'POST', headers: { authorization: `Bearer ${ASK}` }, body: JSON.stringify({ question }) }));
  const build = (callModel: CallModel) => {
    const t = tools();
    return createLabHandler({ askToken: ASK, tools: new Map([['get_guest', t.getGuest]]), alertTools: t, mediaTools: new Map([['check_vpn', tool('check_vpn', {})]]), callModel, model: 'm', checks: {}, log: () => {} });
  };

  it('answers a security question about a guest without calling the model or a media check', async () => {
    const callModel = vi.fn();
    const body = (await (await post(build(callModel as never), ASKED)).json()) as { answer: string; toolCalls: Array<{ name: string }>; proposals: unknown[] };
    expect(callModel).not.toHaveBeenCalled();
    expect(body.proposals).toEqual([]);
    expect(body.answer).toContain(NO_VERDICT);
    expect(body.toolCalls.map((t) => t.name)).toEqual(['get_guest', 'list_posts']);
  });

  it('answers a plain question about a guest by code, so alert text never reaches a model', async () => {
    const callModel = vi.fn();
    const body = (await (await post(build(callModel as never), 'what is up with lxc 251')).json()) as { answer: string; proposals: unknown[] };
    expect(callModel).not.toHaveBeenCalled();
    expect(body.proposals).toEqual([]);
    expect(body.answer).toContain('Guest 251 (code-ide-251)');
    expect(body.answer).toContain('not inside guest 251');
  });

  it('leaves a plain question on /v1/ask to the lab loop', async () => {
    const callModel = vi.fn(async (_b: Record<string, unknown>) => ({ content: [{ type: 'text', text: 'mp0.' }], stop_reason: 'end_turn' }));
    const res = await build(callModel)(new Request('http://x/v1/ask', { method: 'POST', headers: { authorization: `Bearer ${ASK}` }, body: JSON.stringify({ question: 'what are the mounts of lxc 251' }) }));
    expect(((await res.json()) as { answer: string }).answer).toBe('mp0.');
  });
});

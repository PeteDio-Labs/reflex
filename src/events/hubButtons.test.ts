/** Hub quick-action buttons: owner only, one answer per alert, recorded for get_alert. Offline, fake Discord. */
import { describe, it, expect, vi, beforeEach } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { MessageFlags } from 'discord.js';
import { createInteractionHandler, onHubButtonOnly } from './interactionCreate.js';
import { createPostHandler } from '../server/routes/post.js';
import { readAnswers } from '../server/alertLog.js';
import { alertTool } from '../lab/tools/alerts.js';
import { hubCustomId } from '../hub/hub.js';
import { config } from '../config.js';

const OWNER = '111111111111111111';
const ID = 'AL-7K3F9';
let log = '';

function tap(customId: string, userId = OWNER) {
  const deferUpdate = vi.fn().mockResolvedValue(undefined);
  const editReply = vi.fn().mockResolvedValue(undefined);
  const reply = vi.fn().mockResolvedValue(undefined);
  const interaction = {
    isButton: () => true,
    isChatInputCommand: () => false,
    customId,
    user: { id: userId },
    component: { label: 'Approve' },
    message: { content: '**x**\nhello\n-# ref AL-7K3F9' },
    deferUpdate,
    editReply,
    reply,
  } as never;
  return { interaction, deferUpdate, editReply, reply };
}

beforeEach(() => {
  log = join(mkdtempSync(join(tmpdir(), 'hubbtn-')), 'alerts.jsonl');
  config.alerts.logPath = log;
  config.discord.ownerUserId = OWNER;
});

describe('hub buttons', () => {
  it('records the owner tap once, edits the DM and removes the buttons', async () => {
    const { interaction, deferUpdate, editReply } = tap(hubCustomId(ID, 'approve'));
    await createInteractionHandler()(interaction);
    expect(deferUpdate).toHaveBeenCalledTimes(1);
    expect(editReply).toHaveBeenCalledWith({ content: expect.stringContaining('Answered: Approve'), components: [] });
    const a = readAnswers(ID);
    expect(a).toEqual([{ id: ID, action: 'approve', at: expect.any(String) }]);
    expect(readAnswers('AL-00000')).toEqual([]);
  });

  it("Synapse's handler records a hub tap, and ignores every other button and command", async () => {
    const other = tap('media:approve:1');
    await onHubButtonOnly(other.interaction);
    await onHubButtonOnly({ isButton: () => false, isChatInputCommand: () => true, commandName: 'update' } as never);
    expect(other.reply).not.toHaveBeenCalled();
    expect(other.deferUpdate).not.toHaveBeenCalled();
    await onHubButtonOnly(tap(hubCustomId(ID, 'approve')).interaction);
    expect(readAnswers(ID).map((x) => x.action)).toEqual(['approve']);
  });

  it('refuses anyone but the owner, ephemerally, and records nothing', async () => {
    const { interaction, reply, deferUpdate } = tap(hubCustomId(ID, 'approve'), '999');
    await createInteractionHandler()(interaction);
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
    expect(deferUpdate).not.toHaveBeenCalled();
    expect(readAnswers()).toEqual([]);
  });

  it('ignores a second tap with an ephemeral "already answered"', async () => {
    const h = createInteractionHandler();
    await h(tap(hubCustomId(ID, 'approve')).interaction);
    const second = tap(hubCustomId(ID, 'deny'));
    await h(second.interaction);
    expect(second.reply).toHaveBeenCalledWith({ content: 'Already answered.', flags: MessageFlags.Ephemeral });
    expect(second.deferUpdate).not.toHaveBeenCalled();
    expect(readAnswers(ID).map((x) => x.action)).toEqual(['approve']);
  });

  it('get_alert shows the answer, or says no answer yet', async () => {
    const tool = alertTool(log);
    const poster = { post: vi.fn(async () => ({ messageId: 'm' })) };
    const a = express();
    a.use(express.json());
    a.post('/v1/post', createPostHandler(poster));
    const token = config.httpServer.notifyToken || 'test-notify-token';
    const res = await request(a).post('/v1/post').set('authorization', `Bearer ${token}`).send({ from: 's', message: 'm', severity: 'page', actions: [{ id: 'yes', label: 'Yes' }] });
    const id = res.body.id as string;
    expect(((await tool.run({ id })) as { data: { answer: unknown } }).data.answer).toBe('no answer yet');
    await createInteractionHandler()(tap(hubCustomId(id, 'yes')).interaction);
    const out = (await tool.run({ id })) as { data: { answer: { action: string; at: string } } };
    expect(out.data.answer).toMatchObject({ action: 'yes', at: expect.any(String) });
  });
});

describe('POST /v1/post actions', () => {
  const token = () => config.httpServer.notifyToken || 'test-notify-token';
  const send = (poster: { post: ReturnType<typeof vi.fn> }, body: object) => {
    const a = express();
    a.use(express.json());
    a.post('/v1/post', createPostHandler(poster as never));
    return request(a).post('/v1/post').set('authorization', `Bearer ${token()}`).send(body);
  };
  const base = { from: 's', message: 'm', severity: 'page' };

  it('passes valid actions and the alert id to the poster', async () => {
    const poster = { post: vi.fn(async () => ({ messageId: 'm' })) };
    const res = await send(poster, { ...base, actions: [{ id: 'a-1', label: 'One' }] }).expect(200);
    expect(poster.post).toHaveBeenCalledWith(expect.stringContaining('ref'), { actions: [{ id: 'a-1', label: 'One' }], alertId: res.body.id });
  });
  it('rejects duplicate ids, a fifth button, a bad id and a long label', async () => {
    const poster = { post: vi.fn(async () => ({ messageId: 'm' })) };
    const ok = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `a${i}`, label: 'L' }));
    await send(poster, { ...base, actions: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] }).expect(400);
    await send(poster, { ...base, actions: ok(5) }).expect(400);
    await send(poster, { ...base, actions: [{ id: 'Bad_ID', label: 'A' }] }).expect(400);
    await send(poster, { ...base, actions: [{ id: 'a', label: 'x'.repeat(31) }] }).expect(400);
    await send(poster, { ...base, actions: ok(4) }).expect(200);
    expect(poster.post).toHaveBeenCalledTimes(1);
  });
  it('keeps the whole customId within 100 characters at the longest ids', () => {
    expect(hubCustomId(ID, 'a'.repeat(24)).length).toBeLessThanOrEqual(100);
  });
  it('without actions calls the poster as before', async () => {
    const poster = { post: vi.fn(async () => ({ messageId: 'm' })) };
    await send(poster, base).expect(200);
    expect(poster.post.mock.calls[0]).toHaveLength(1);
  });
});

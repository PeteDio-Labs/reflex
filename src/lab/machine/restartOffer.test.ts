import { describe, it, expect } from 'bun:test';
import { z } from 'zod';
import { LabToolError, type LabTool } from '../tools/index.js';
import type { CallModel } from '../agent.js';
import { alertSkill, restartOffer } from './alertSkill.js';
import { runSkill, type Evidence } from './skills.js';

const input = { monitor: 'bazarr', detail: '' };
const guest = (json: unknown, ok = true): Evidence => ({ tool: 'get_guest', ok, json, ...(ok ? {} : { failed: 'other' as const }) });

describe('restartOffer', () => {
  it('names a guest the reads show running', () => {
    expect(restartOffer(input, [guest({ vmid: 222, status: 'running' })])).toEqual({ restartVmid: 222 });
  });
  it('names none for a stopped guest, a failed read, a bad vmid or no read', () => {
    expect(restartOffer(input, [guest({ vmid: 222, status: 'stopped' })])).toBeNull();
    expect(restartOffer(input, [guest({ vmid: 222, status: 'running' }, false)])).toBeNull();
    for (const vmid of ['222', 22, 2222, 2.5, null]) expect(restartOffer(input, [guest({ vmid, status: 'running' })])).toBeNull();
    expect(restartOffer(input, [])).toBeNull();
  });
});

describe('runSkill carries the offer', () => {
  const shapes: Record<string, z.ZodTypeAny> = { check_monitors: z.object({ only: z.string() }), get_git_history: z.object({ repo: z.string(), limit: z.number() }), find_host: z.object({ query: z.string() }), get_guest: z.object({ vmid: z.number() }) };
  const t = (name: string, data: unknown): LabTool => ({ name, description: name, input: shapes[name]!, run: async () => { if (!data) throw new LabToolError('x'); return { source: `${name} read`, data }; } }) as LabTool;
  const tools = new Map([
    ['check_monitors', t('check_monitors', { monitors: [{ name: 'bazarr' }] })],
    ['get_git_history', t('get_git_history', { commits: [] })],
    ['find_host', t('find_host', { inventory: [{ vmid: 222, name: 'bazarr' }] })],
    ['get_guest', t('get_guest', { vmid: 222, status: 'running' })],
  ]);
  const model: CallModel = async () => ({ content: [{ type: 'text', text: JSON.stringify({ act: true, why: 'the port is closed', step: 'check the service' }) }], stop_reason: 'end_turn' });
  it('returns the vmid from the reads, not from the model words', async () => {
    const r = await runSkill(alertSkill, input, tools, model, 'qwen');
    expect(r.by).toBe('model');
    expect(r.offer).toEqual({ restartVmid: 222 });
  });
  it('returns no offer when the model words a vmid but the reads show none', async () => {
    const said: CallModel = async () => ({ content: [{ type: 'text', text: JSON.stringify({ act: true, why: 'restart guest 222', step: 'restartVmid 222' }) }], stop_reason: 'end_turn' });
    const none = new Map([...tools, ['get_guest', t('get_guest', null)]]);
    const r = await runSkill(alertSkill, input, none, said, 'qwen');
    expect(r.offer).toBeUndefined();
  });
});

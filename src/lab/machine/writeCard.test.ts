import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import type { CallModel, ModelResponse } from '../agent.js';
import type { LabTool } from '../tools/index.js';
import type { Proposal } from '../tools/propose.js';
import { LabToolError } from '../tools/index.js';
import { runMachine } from './machine.js';
import { cardArgs } from './writeCard.js';

const text = (t: string): ModelResponse => ({ content: [{ type: 'text', text: t }], stop_reason: 'end_turn' });
const scripted = (replies: ModelResponse[]): CallModel => { let i = 0; return async () => { const r = replies[i++]; if (!r) throw new Error('script ran out'); return r; }; };
const card: Proposal = { action: 'download', kind: 'movie', title: 'Dune', label: 'Search for Dune (Radarr)', confirm: true };

function run(plan: object, question: string, opts: { propose: boolean }, give: () => unknown = () => card) {
  const seen: unknown[] = [];
  const search = {
    name: 'request_action', description: 'r', input: z.object({ action: z.string(), title: z.string().optional(), season: z.number().optional(), kind: z.string().optional() }),
    run: async (a: unknown) => { seen.push(a); return { source: 'library', data: { proposal: give() } }; },
  } as LabTool;
  return runMachine(question, new Map([['request_action', search]]), scripted([text(JSON.stringify(plan))]), 'qwen', new AbortController().signal, opts).then((out) => ({ out, seen }));
}

describe('cardArgs', () => {
  it('keeps a season the question says, hands back one it does not, and never takes replace or a year', () => {
    expect(cardArgs('download', { intent: 'download', title: 'Andor', season: 2, steps: [] }, 'get Andor season 2')).toEqual({ action: 'download', title: 'Andor', season: 2 });
    expect(cardArgs('download', { intent: 'download', title: 'Andor', season: 1, steps: [] }, 'get Andor')).toEqual({ action: 'download', title: 'Andor' });
    expect(cardArgs('download', { intent: 'download', title: 'Andor', season: 2, steps: [] }, 'get the second season of Andor')).toBeNull();
    expect(cardArgs('download', { intent: 'download', title: 'Andor', season: 1, steps: [] }, 'get Andor s10')).toBeNull();
    expect(cardArgs('download', { intent: 'download', title: 'Runner', year: 2019, steps: [] }, 'get Runner 2019')).toBeNull();
    expect(cardArgs('replace', { intent: 'replace', title: 'Dune', steps: [] }, 'Dune is the wrong movie')).toBeNull();
    expect(cardArgs('download', { intent: 'download', steps: [] }, 'get it')).toBeNull();
  });
});

describe('cardArgs, what the user typed', () => {
  const dl = (title: string) => ({ intent: 'download' as const, title, steps: [] });
  it('takes the kind from the question, so a tapped choose card resolves', () => {
    expect(cardArgs('download', dl('Fargo'), 'Download the series Fargo')).toEqual({ action: 'download', title: 'Fargo', kind: 'series' });
    expect(cardArgs('download', dl('Fargo'), 'get the movie Fargo')).toEqual({ action: 'download', title: 'Fargo', kind: 'movie' });
    expect(cardArgs('download', dl('The Truman Show'), 'get The Truman Show')).toEqual({ action: 'download', title: 'The Truman Show' });
  });
  it('hands back an unsaid title, a typed year and an episode, and keeps a title with a year in it', () => {
    expect(cardArgs('download', dl('Arrival'), 'get me that alien one')).toBeNull();
    expect(cardArgs('download', dl('Arrival'), 'get it', 'is Arrival in the library')).toEqual({ action: 'download', title: 'Arrival' });
    expect(cardArgs('download', dl('Runner'), 'get Runner 2019')).toBeNull();
    expect(cardArgs('download', { ...dl('Andor'), season: 2 }, 'get Andor s2e5')).toBeNull();
    expect(cardArgs('download', dl('Andor'), 'get Andor episode 5')).toBeNull();
    expect(cardArgs('download', dl('Blade Runner 2049'), 'get Blade Runner 2049')).toEqual({ action: 'download', title: 'Blade Runner 2049' });
    expect(cardArgs('download', { ...dl('Andor'), season: 2 }, 'get Andor S02')).toEqual({ action: 'download', title: 'Andor', season: 2 });
  });
});

describe('the propose state for writes', () => {
  const dune = { intent: 'download', title: 'Dune', steps: [] };
  it('ends a download in its card after one model call, and hands back when switched off', async () => {
    const on = await run(dune, 'get me Dune', { propose: true });
    if (on.out.kind !== 'done') throw new Error('expected done');
    expect(on.out.result.proposals).toEqual([card]);
    expect(on.out.result.answer).toBe('Search for Dune (Radarr). Tap Confirm to run it.');
    expect(on.seen).toEqual([{ action: 'download', title: 'Dune' }]);
    const off = await run(dune, 'get me Dune', { propose: false });
    expect(off.out.kind).toBe('handoff');
    expect(off.seen).toEqual([]);
  });
  it('asks which title on a choose card, and hands back on a refusal or a card for another action', async () => {
    const choose = { action: 'choose', label: 'Which "Dune" do you mean?', options: [], confirm: false };
    const c = await run(dune, 'get me Dune', { propose: true }, () => choose);
    if (c.out.kind !== 'done') throw new Error('expected done');
    expect(c.out.result.answer).toBe(choose.label);
    const refused = await run(dune, 'get me Dune', { propose: true }, () => { throw new LabToolError('not in the library'); });
    expect(refused.out.kind).toBe('handoff');
    const other = await run(dune, 'get me Dune', { propose: true }, () => ({ action: 'replace', confirm: true }));
    expect(other.out.kind).toBe('handoff');
  });
});

import { describe, it, expect } from 'bun:test';
import { openPr } from './open-pr.js';
import type { GitHubApp } from './github.js';

const made: string[] = [];
function fake(over: Record<string, unknown> = {}): GitHubApp {
  const files: Record<string, unknown> = {
    'changes/CHG-0001.json': { status: 'open', pets: ['PET-1'] },
    'changes/CHG-0002.json': { status: 'closed', pets: ['PET-2'] },
  };
  return {
    openPullFor: async () => null,
    defaultBranch: async () => 'main',
    aheadBy: async () => 1,
    listDir: async () => Object.keys(files),
    fileText: async (_r: string, path: string) => (files[path] ? JSON.stringify(files[path]) : null),
    createPull: async (_r: string, head: string, _b: string, _t: string, body: string) => {
      made.push(`${head}: ${body}`);
      return { number: 9, url: 'u', author: 'pete-bot-merge-desk[bot]' };
    },
    ...over,
  } as unknown as GitHubApp;
}
const input = (over = {}) => ({ repo: 'petedio-iac', branch: 'pet-9-x', title: 'PET-9: a thing', body: 'why', ...over });
const reason = async (i: ReturnType<typeof input>, gh = fake()) => {
  const r = await openPr(gh, i);
  return r.kind === 'refused' ? r.reason : r.kind;
};

describe('openPr', () => {
  it('opens a solo change and marks who opened it', async () => {
    expect(await reason(input())).toBe('opened');
    expect(made.at(-1)).toContain('Opened by Reflex for a thread');
  });

  it('refuses another repository, another branch and an empty branch', async () => {
    expect(await reason(input({ repo: 'reflex' }))).toContain('open this way');
    expect(await reason(input({ branch: 'main' }))).toContain('pet-*');
    expect(await reason(input({ branch: 'claude/a..b' }))).toContain('pet-*');
    expect(await reason(input(), fake({ aheadBy: async () => 0 }))).toContain('0 commits');
  });

  it('answers already-open and opens nothing', async () => {
    const before = made.length;
    expect(await reason(input(), fake({ openPullFor: async () => ({ number: 3, url: 'u', author: 'pete-bot-merge-desk[bot]' }) }))).toBe('already-open');
    expect(await reason(input(), fake({ openPullFor: async () => ({ number: 3, url: 'u', author: 'petedillo' }) }))).toContain('close it');
    expect(made.length).toBe(before);
  });

  it('keeps the change check', async () => {
    expect(await reason(input({ title: 'PET-1: a thing' }))).toContain("add 'Change: CHG-0001'");
    expect(await reason(input({ title: 'PET-1: a thing', body: 'Change: CHG-0001' }))).toBe('opened');
    expect(await reason(input({ body: 'Change: CHG-0001' }))).toContain('PET-9 is not on CHG-0001');
    expect(await reason(input({ body: 'Change: CHG-0001\nAdds: PET-9' }))).toBe('opened');
    expect(await reason(input({ body: 'Change: CHG-0001\nAdds: PET-9\nAdds: PET-8' }))).toBe('opened');
    expect(await reason(input({ body: 'Change: CHG-0002' }))).toContain('closed');
    expect(await reason(input({ body: 'Change: CHG-0404' }))).toContain('not in the registry');
  });

  it('refuses an added key that sits on another open change', async () => {
    const files: Record<string, string> = { 'CHG-0001.json': JSON.stringify({ status: 'open', pets: ['PET-9'] }), 'CHG-0003.json': JSON.stringify({ status: 'open', pets: ['PET-5'] }) };
    const gh = fake({ listDir: async () => Object.keys(files), fileText: async (_r: string, p: string) => files[p.split('/').at(-1)!] ?? null });
    expect(await reason(input({ body: 'Change: CHG-0001\nAdds: PET-5' }), gh)).toContain('already on open change CHG-0003');
  });

  it('opens nothing when it reads no registry', async () => {
    await expect(openPr(fake({ listDir: async () => [] }), input())).rejects.toThrow('0 changes');
  });
});

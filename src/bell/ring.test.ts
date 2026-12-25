import { describe, expect, test } from 'bun:test';
import { bellText, ring, type BellGithub } from './ring.js';

function fake(files: Record<string, string>, comments: string[] = []) {
  const posted: Array<{ repo: string; n: number; body: string }> = [];
  const gh: BellGithub = {
    readFile: async (_r, p) => files[p] ?? null,
    listComments: async () => comments.map((body) => ({ author: 'github-actions[bot]', body, htmlUrl: '', updatedAt: '' })),
    comment: async (repo, n, body) => {
      posted.push({ repo, n, body });
    },
  };
  return { gh, posted };
}
const entry = (o: object) => JSON.stringify({ n: 22, role: 'x', ...o });

describe('ring', () => {
  test('posts one id-only comment on the registered PR', async () => {
    const { gh, posted } = fake({ 'chats/0022.json': entry({ bell: { repo: 'reflex', pr: 363 } }) });
    const out = await ring('0022', 'b-1', { github: gh });
    expect(out).toEqual({ outcome: 'rung', repo: 'reflex', pr: 363 });
    expect(posted).toHaveLength(1);
    expect(posted[0]!.body).toBe(bellText('0022', 'b-1'));
    expect(posted[0]!.body).toContain('b-1');
  });
  test('rings once per bus id', async () => {
    const { gh, posted } = fake({ 'chats/0022.json': entry({ bell: { repo: 'reflex', pr: 363 } }) }, [bellText('0022', 'b-1')]);
    expect((await ring('0022', 'b-1', { github: gh })).outcome).toBe('repeat');
    expect(posted).toHaveLength(0);
    expect((await ring('0022', 'b-2', { github: gh })).outcome).toBe('rung');
  });
  test('a marker typed by a person does not silence the ring', async () => {
    const { gh, posted } = fake({ 'chats/0022.json': entry({ bell: { repo: 'reflex', pr: 363 } }) });
    const forged: BellGithub = { ...gh, listComments: async () => [{ author: 'mallory', body: bellText('0022', 'b-1'), htmlUrl: '', updatedAt: '' }] };
    expect((await ring('0022', 'b-1', { github: forged })).outcome).toBe('rung');
    expect(posted).toHaveLength(1);
  });
  test('a bad registry repo name is refused', async () => {
    const { gh } = fake({});
    expect((await ring('0022', 'b-1', { github: gh, registryRepo: '../x' })).outcome).toBe('refused');
  });
  test('a chat with no registered PR rings nothing', async () => {
    const { gh, posted } = fake({ 'chats/0022.json': entry({}) });
    expect((await ring('0022', 'b-1', { github: gh })).outcome).toBe('no-pr');
    expect((await ring('0023', 'b-1', { github: gh })).outcome).toBe('no-pr');
    expect(posted).toHaveLength(0);
  });
  test('refuses a repo off the list, a bad PR number, a bad chat and a bad id', async () => {
    for (const bell of [{ repo: 'evil', pr: 1 }, { repo: 'reflex', pr: 0 }, { repo: 'reflex', pr: 1.5 }, { repo: '../x', pr: 1 }]) {
      const { gh, posted } = fake({ 'chats/0022.json': entry({ bell }) });
      expect((await ring('0022', 'b-1', { github: gh })).outcome).toBe('no-pr');
      expect(posted).toHaveLength(0);
    }
    const { gh } = fake({});
    expect((await ring('22', 'b-1', { github: gh })).outcome).toBe('refused');
    expect((await ring('0022', 'b 1 <x>', { github: gh })).outcome).toBe('refused');
  });
  test('a registry entry that is not JSON rings nothing', async () => {
    const { gh } = fake({ 'chats/0022.json': 'nope' });
    expect((await ring('0022', 'b-1', { github: gh })).outcome).toBe('no-pr');
  });
});

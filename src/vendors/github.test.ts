import { describe, expect, test } from 'bun:test';
import { Glob } from 'bun';
import { GITHUB_API, githubHeaders } from './github.js';

describe('github adapter', () => {
  test('sends a bearer only when given one', () => {
    expect(githubHeaders('pete-bot', 't')).toEqual({
      Accept: 'application/vnd.github+json',
      Authorization: 'Bearer t',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'pete-bot',
    });
    expect(githubHeaders('lab-agent')).not.toHaveProperty('Authorization');
    expect(GITHUB_API).toBe('https://api.github.com');
  });
  test('no other source file names GitHub\'s API host or version header', async () => {
    const src = `${import.meta.dir}/..`;
    let read = 0;
    const offenders: string[] = [];
    for await (const file of new Glob('**/*.ts').scan(src)) {
      if (file.endsWith('.test.ts') || file === 'vendors/github.ts') continue;
      read++;
      const text = await Bun.file(`${src}/${file}`).text();
      if (/['"`]https:\/\/api\.github\.com|x-github-api-version['"]?\s*:/i.test(text)) offenders.push(file);
    }
    expect(read).toBeGreaterThan(50);
    expect(offenders).toEqual([]);
  });
});

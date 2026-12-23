import { describe, expect, test } from 'bun:test';
import { Glob } from 'bun';
import { planeHeaders, planeWorkspaceUrl } from './plane.js';

describe('plane adapter', () => {
  test('builds the workspace URL and headers', () => {
    expect(planeWorkspaceUrl('http://plane:8080/', 'petedio')).toBe('http://plane:8080/api/v1/workspaces/petedio');
    expect(planeHeaders('t')).toEqual({ 'X-API-Key': 't', Accept: 'application/json' });
  });
  test('no other source file names the Plane API path or token header', async () => {
    const src = `${import.meta.dir}/..`;
    let read = 0;
    const offenders: string[] = [];
    for await (const file of new Glob('**/*.ts').scan(src)) {
      if (file.endsWith('.test.ts') || file === 'vendors/plane.ts') continue;
      read++;
      const text = await Bun.file(`${src}/${file}`).text();
      if (/\/api\/v1\/workspaces\/\$\{|['"]X-API-Key['"]\s*:/.test(text)) offenders.push(file);
    }
    expect(read).toBeGreaterThan(50);
    expect(offenders).toEqual([]);
  });
});

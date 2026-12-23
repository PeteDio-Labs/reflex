import { describe, expect, test } from 'bun:test';
import { BARRIER_SERVICES } from './door.js';
import { buildBarrierTools } from './tools.js';

const env = {
  BARRIER_PVE_URL: 'https://pve.test:8006', BARRIER_PVE_TOKEN_ID: 'barrier@pve!audit', BARRIER_PVE_TOKEN_SECRET: 'x', BARRIER_PVE_CA_FILE: '/ca',
  BARRIER_KUMA_URL: 'http://kuma.test', BARRIER_KUMA_SLUG: 'lab', BARRIER_MTRACE_URL: 'http://t.test', BARRIER_MTRACE_TOKEN: 'x',
  BARRIER_SEARCH_URL: 'http://s.test', BARRIER_SEARCH_TOKEN: 'x', BARRIER_PLANE_URL: 'http://p.test', BARRIER_PLANE_WORKSPACE: 'w', BARRIER_PLANE_PROJECTS: 'PET', BARRIER_PLANE_TOKEN: 'x',
};
const ca = () => '-----BEGIN CERTIFICATE-----';

describe('barrier tools', () => {
  test('every tool a service names exists, so no grant is silently empty', () => {
    const all = buildBarrierTools(env, new Set(['health', 'media', 'search', 'plane']), ca);
    for (const names of Object.values(BARRIER_SERVICES)) for (const name of names) expect(all.has(name)).toBe(true);
  });

  test('needs no credential for a service nobody has', () => expect(buildBarrierTools({}, new Set(), ca).size).toBe(0));

  test('refuses a project list it cannot read, and trims spaces', () => {
    expect(() => buildBarrierTools({ ...env, BARRIER_PLANE_PROJECTS: 'PET, fol' }, new Set(['plane']), ca)).toThrow('BARRIER_PLANE_PROJECTS');
    expect(buildBarrierTools({ ...env, BARRIER_PLANE_PROJECTS: 'PET, FOL' }, new Set(['plane']), ca).size).toBe(2);
  });

  test('refuses a granted service with no settings', () => {
    expect(() => buildBarrierTools({}, new Set(['media']), ca)).toThrow('BARRIER_MTRACE_URL');
  });
});

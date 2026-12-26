import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { AUDIENCE, verifyRunToken } from './deployStopped.js';

const NOW = Date.parse('2026-12-26T22:00:00Z');
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keys = async () => [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1' }];
const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

function token(over: Record<string, unknown> = {}, key = privateKey) {
  const body = `${enc({ alg: 'RS256', kid: 'k1' })}.${enc({
    iss: 'https://token.actions.githubusercontent.com',
    aud: AUDIENCE,
    exp: NOW / 1000 + 300,
    repository: 'PeteDio-Labs/medulla',
    ref: 'refs/heads/main',
    run_id: '42',
    ...over,
  })}`;
  return `${body}.${sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`;
}

describe('a run token', () => {
  test('a listed repository on main passes', async () => {
    expect(await verifyRunToken(token(), keys, NOW)).toEqual({ repository: 'PeteDio-Labs/medulla', ref: 'refs/heads/main', run_id: '42' });
  });

  test('a wrong audience, repository, branch, age, signer or shape does not', async () => {
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    for (const t of [
      token({ aud: 'https://github.com/PeteDio-Labs' }),
      token({ repository: 'someone/else' }),
      token({ ref: 'refs/heads/x' }),
      token({ exp: NOW / 1000 - 1 }),
      token({ iss: 'https://example.com' }),
      token({}, other),
      'not-a-token',
      `${enc(null)}.${enc(null)}.x`,
    ]) {
      expect(await verifyRunToken(t, keys, NOW)).toBeNull();
    }
  });
});

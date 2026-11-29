import { generateKeyPairSync } from 'node:crypto';

import { SignJWT, importPKCS8 } from 'jose';
import { describe, expect, it } from 'vitest';

import { SIGNUP_PROOF_AUDIENCE, SIGNUP_PROOF_ISSUER, SIGNUP_PROOF_TYP, verifySignupProof } from '../lib/signup-proof.js';

// SIGNUP-PROVIDER-FIRST-1 (LOCKED) PF-1 / PF-2 — the Personal signup proof verifies only
// with the right key, issuer, audience, typ, expiry and provider.

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIV = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const PUB = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

async function mint(over: { aud?: string; typ?: string; iss?: string; idp?: string; exp?: number; key?: string } = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ email: 'pat@gmail.com', idp: over.idp ?? 'google' })
    .setProtectedHeader({ alg: 'RS256', typ: over.typ ?? SIGNUP_PROOF_TYP })
    .setIssuer(over.iss ?? SIGNUP_PROOF_ISSUER)
    .setAudience(over.aud ?? SIGNUP_PROOF_AUDIENCE)
    .setSubject('google-sub')
    .setIssuedAt(now)
    .setExpirationTime(over.exp ?? now + 900)
    .sign(await importPKCS8(over.key ?? PRIV, 'RS256'));
}

describe('verifySignupProof', () => {
  it('accepts a proof from Aramo for Google or Apple', async () => {
    expect(await verifySignupProof(await mint(), PUB)).toEqual({ email: 'pat@gmail.com', idp: 'google', sub: 'google-sub' });
    expect(await verifySignupProof(await mint({ idp: 'apple' }), PUB)).toMatchObject({ idp: 'apple' });
  });

  it('refuses an access-token audience, a wrong typ or issuer, an expired proof, another key, another provider', async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const t of [
      await mint({ aud: 'aramo-api' }),
      await mint({ typ: 'JWT' }),
      await mint({ iss: 'someone' }),
      await mint({ exp: now - 10 }),
      await mint({ key: other }),
      await mint({ idp: 'microsoft' }),
    ]) {
      expect(await verifySignupProof(t, PUB)).toBeNull();
    }
    expect(await verifySignupProof('not-a-jwt', PUB)).toBeNull();
    expect(await verifySignupProof(await mint(), undefined)).toBeNull();
  });
});

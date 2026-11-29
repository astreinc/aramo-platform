import { createHash, createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { SignJWT, importPKCS8, type CryptoKey } from 'jose';
import { SIGNUP_PROOF_AUDIENCE, SIGNUP_PROOF_TTL_SECONDS, SIGNUP_PROOF_TYP } from '@aramo/auth';

// Per directive §3 Topic 2 (JWT contract). Byte-exact issuer literal —
// kept in lockstep with libs/auth's ISSUER constant by an issuer-drift
// test (see jwt-issuer.service.spec.ts test 22).
//
// `actor_kind` is emitted in the JWT payload but NOT surfaced via libs/
// auth's AuthContext (which keeps its 6-field shape per Q5 deferral).
//
// Access token TTL = 900 seconds (15 minutes) per Topic 2 + intake lock.

export const ISSUER = 'Aramo Core Auth';
export const ALG = 'RS256';
export const ACCESS_TOKEN_TTL_SECONDS = 900;

// SIGNUP-PROVIDER-FIRST-1 (LOCKED) PF-1 — the Personal signup proof: Google or Apple
// verified this email for a person with no Aramo account. Same RS256 key, a DISTINCT
// audience and typ, so it can never pass as an access token (the guard pins the
// AUTH_AUDIENCE audience), and it is short-lived. platform-admin verifies it with
// AUTH_PUBLIC_KEY at Personal signup `start`.
// The constants (and the verifier) live in @aramo/auth: one place for both sides.

export interface JwtIssuancePayload {
  sub: string;
  // AUTHZ-2: 'platform' is the 4th consumer_type (Lead ruling 3 — extend
  // auth-service, reuse the issuance pipeline). The platform JWT carries
  // tenant_id = PLATFORM_TENANT_SENTINEL_ID (Lead ruling 2 B1); the DDR §13.1
  // tripwire is enforced at the route guard layer (consumer_type partition).
  consumer_type: 'recruiter' | 'portal' | 'ingestion' | 'platform' | 'sign' | 'org';
  tenant_id: string;
  // HF-AUTH-1 — the compact token carries the principal's authorization REVISION,
  // NOT the effective scope list. Effective scopes are resolved server-side at the
  // guard from canonical RBAC (versioned Redis cache), keeping token size bounded
  // independent of scope-catalog growth. The guard compares this value to the
  // current authoritative version for immediate revocation.
  authz_version: number;
  // PR-A1a-3 Ruling 1: optional site axis. Stamped by orchestrators when
  // the user's active membership in tenant is site-scoped; absent for
  // tenant-wide memberships. When absent the JWT claim is OMITTED, not
  // emitted as null — preserves tenant-wide token byte-shape (Ruling 2).
  site_id?: string;
  // AUTH-SIGNIN-1 Amendment M-A1 §3.3/§3.6 — the native-client context, minted
  // ONLY by the native exchange/refresh: `client: 'native'` and the server-owned
  // device session id as `dsid`. Both OMITTED on browser tokens (byte-shape
  // unchanged), the same omit-not-null rule as site_id.
  client?: 'native';
  dsid?: string;
}

@Injectable()
export class JwtIssuerService {
  private cachedSigningKey: CryptoKey | KeyObject | undefined;
  private cachedKeyPem: string | undefined;
  private cachedKid: string | undefined;

  async sign(payload: JwtIssuancePayload): Promise<string> {
    const audience = process.env['AUTH_AUDIENCE'];
    if (audience === undefined || audience.length === 0) {
      throw new Error('AUTH_AUDIENCE is not configured');
    }
    const { signingKey, kid } = await this.resolveKey();
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      sub: payload.sub,
      actor_kind: 'user',
      consumer_type: payload.consumer_type,
      tenant_id: payload.tenant_id,
      // HF-AUTH-1 — authorization REVISION reference, not the scope list. No
      // `scopes` claim is emitted; the guard resolves effective scopes server-side.
      authz_version: payload.authz_version,
      ...(payload.site_id !== undefined ? { site_id: payload.site_id } : {}),
      ...(payload.client !== undefined ? { client: payload.client } : {}),
      ...(payload.dsid !== undefined ? { dsid: payload.dsid } : {}),
    })
      .setProtectedHeader({ alg: ALG, kid, typ: 'JWT' })
      .setIssuer(ISSUER)
      .setAudience(audience)
      .setSubject(payload.sub)
      .setIssuedAt(now)
      .setExpirationTime(now + ACCESS_TOKEN_TTL_SECONDS)
      .sign(signingKey);
  }

  /** PF-1 — the signed proof that `idp` verified `email` (subject = the Cognito subject). */
  async signSignupProof(input: { email: string; idp: string; sub: string }): Promise<string> {
    const { signingKey, kid } = await this.resolveKey();
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ email: input.email, idp: input.idp })
      .setProtectedHeader({ alg: ALG, kid, typ: SIGNUP_PROOF_TYP })
      .setIssuer(ISSUER)
      .setAudience(SIGNUP_PROOF_AUDIENCE)
      .setSubject(input.sub)
      .setIssuedAt(now)
      .setExpirationTime(now + SIGNUP_PROOF_TTL_SECONDS)
      .sign(signingKey);
  }

  private async resolveKey(): Promise<{ signingKey: CryptoKey | KeyObject; kid: string }> {
    const pem = process.env['AUTH_PRIVATE_KEY'];
    if (pem === undefined || pem.length === 0) {
      throw new Error('AUTH_PRIVATE_KEY is not configured');
    }
    if (this.cachedSigningKey !== undefined && this.cachedKeyPem === pem && this.cachedKid !== undefined) {
      return { signingKey: this.cachedSigningKey, kid: this.cachedKid };
    }
    const signingKey = (await importPKCS8(pem, ALG)) as CryptoKey | KeyObject;
    // Derive kid from the corresponding public key's SPKI DER fingerprint
    // so /.well-known/jwks.json publishes the same kid the issuer signs with.
    const privKeyObj = createPrivateKey({ key: pem, format: 'pem' });
    const pubKeyObj = createPublicKey(privKeyObj);
    const kid = computeKid(pubKeyObj);
    this.cachedSigningKey = signingKey;
    this.cachedKeyPem = pem;
    this.cachedKid = kid;
    return { signingKey, kid };
  }
}

export function computeKid(pubKey: KeyObject): string {
  const spkiDer = pubKey.export({ format: 'der', type: 'spki' });
  return createHash('sha256').update(spkiDer).digest('base64url');
}

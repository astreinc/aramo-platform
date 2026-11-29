import { importSPKI, jwtVerify } from 'jose';

// SIGNUP-PROVIDER-FIRST-1 (LOCKED) PF-1 / PF-2 — the Personal signup proof: Google or
// Apple verified this email for a person with no Aramo account. auth-service signs it
// with the access-token key (AUTH_PRIVATE_KEY) but a DISTINCT audience and typ, so it
// can never pass as an access token (the guard pins AUTH_AUDIENCE). platform-admin
// verifies it with AUTH_PUBLIC_KEY at Personal signup `start`. One place for both.

export const SIGNUP_PROOF_ISSUER = 'Aramo Core Auth';
export const SIGNUP_PROOF_AUDIENCE = 'aramo:personal-signup-proof';
export const SIGNUP_PROOF_TYP = 'signup-proof+jwt';
export const SIGNUP_PROOF_TTL_SECONDS = 900;
export const SIGNUP_PROOF_IDPS: readonly string[] = ['google', 'apple'];

export interface SignupProof {
  readonly email: string;
  readonly idp: string;
  readonly sub: string;
}

/** The proof's claims, or null when it does not verify (signature, issuer, audience, typ, expiry, idp). */
export async function verifySignupProof(token: string, publicKeyPem: string | undefined = process.env['AUTH_PUBLIC_KEY']): Promise<SignupProof | null> {
  if (publicKeyPem === undefined || publicKeyPem.length === 0 || token.length === 0 || token.length > 4096) return null;
  try {
    const key = await importSPKI(publicKeyPem, 'RS256');
    const { payload, protectedHeader } = await jwtVerify(token, key, {
      issuer: SIGNUP_PROOF_ISSUER,
      audience: SIGNUP_PROOF_AUDIENCE,
      algorithms: ['RS256'],
      typ: SIGNUP_PROOF_TYP,
      requiredClaims: ['exp', 'sub'],
    });
    if (protectedHeader.typ !== SIGNUP_PROOF_TYP) return null;
    const email = payload['email'];
    const idp = payload['idp'];
    if (typeof email !== 'string' || typeof idp !== 'string' || !SIGNUP_PROOF_IDPS.includes(idp) || typeof payload.sub !== 'string') return null;
    return { email, idp, sub: payload.sub };
  } catch {
    return null;
  }
}

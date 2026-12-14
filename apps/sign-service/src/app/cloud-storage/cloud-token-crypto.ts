import { signSecretBox } from '../sign-secret-box.js';

// SIGN-FREE-PARITY-1 S6 — cloud storage OAuth tokens (and the pending PKCE verifier) are
// stored ENCRYPTED at rest under the service key SIGN_CLOUD_TOKEN_KEY (32 bytes, base64).
// Without the key no account can be connected (fail closed) and no stored token can be read,
// so every provider reports unavailable. The cipher is the one Sign helper (sign-secret-box.ts,
// Phase 3 R-10); this module only binds its key variable.

export const CLOUD_TOKEN_KEY_ENV = 'SIGN_CLOUD_TOKEN_KEY';

const box = signSecretBox(CLOUD_TOKEN_KEY_ENV, 'cloud token');

export function cloudTokenKeyAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return box.available(env);
}

export function encryptCloudToken(token: string, env: NodeJS.ProcessEnv = process.env): string {
  return box.encrypt(token, env);
}

export function decryptCloudToken(stored: string, env: NodeJS.ProcessEnv = process.env): string {
  return box.decrypt(stored, env);
}

import { createHash } from 'node:crypto';

import { signSecretBox } from '../sign-secret-box.js';

// Aramo Sign Mobile — provider push tokens are stored ENCRYPTED at rest (M-A3 §2)
// under the service key SIGN_PUSH_TOKEN_KEY (32 bytes, base64). Without the key no
// device can be registered (fail closed) and no stored token can be read. The digest
// (sha256) finds a token registered on another device session without decrypting
// anything. The cipher is the one Sign helper (sign-secret-box.ts, Phase 3 R-10);
// this module only binds its key variable.

const box = signSecretBox('SIGN_PUSH_TOKEN_KEY', 'push token');

export function pushTokenKeyAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return box.available(env);
}

export function pushTokenDigest(provider: string, token: string): string {
  return createHash('sha256').update(`${provider}:${token}`).digest('hex');
}

export function encryptPushToken(token: string, env: NodeJS.ProcessEnv = process.env): string {
  return box.encrypt(token, env);
}

export function decryptPushToken(stored: string, env: NodeJS.ProcessEnv = process.env): string {
  return box.decrypt(stored, env);
}

import { randomBytes } from 'node:crypto';

import { signSecretBox } from '../sign-secret-box.js';

// Sign Unified Product S-5 — webhook signing secrets are ISOLATED per
// subscription and stored ENCRYPTED under the service key SIGN_WEBHOOK_SECRET_KEY
// (32 bytes, base64). Without the key, no subscription can be created and no
// subscription delivery is signed (fail closed). A secret is returned to the
// subscriber exactly once (creation / rotation). The cipher is the one Sign helper
// (sign-secret-box.ts, Phase 3 R-10); this module only binds its key variable.

const box = signSecretBox('SIGN_WEBHOOK_SECRET_KEY', 'secret');

export function webhookSecretsAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return box.available(env);
}

export const newWebhookSecret = (): string => `whs_${randomBytes(32).toString('base64url')}`;

export function encryptWebhookSecret(secret: string, env: NodeJS.ProcessEnv = process.env): string {
  return box.encrypt(secret, env);
}

export function decryptWebhookSecret(stored: string, env: NodeJS.ProcessEnv = process.env): string {
  return box.decrypt(stored, env);
}

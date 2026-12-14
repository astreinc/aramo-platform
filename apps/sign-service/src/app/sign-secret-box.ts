import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-10 (Phase 1 R-12) — the ONE
// AES-256-GCM helper sign-service uses for values stored encrypted at rest. It replaces the three
// copies that were in cloud-storage/cloud-token-crypto.ts (SIGN_CLOUD_TOKEN_KEY),
// integrations/webhook-secrets.ts (SIGN_WEBHOOK_SECRET_KEY) and push/push-token-crypto.ts
// (SIGN_PUSH_TOKEN_KEY). Each caller keeps its own key variable; the stored format is unchanged
// byte for byte, so every value written by the old copies still decrypts:
//
//   v1.<iv 12 bytes base64url>.<GCM tag base64url>.<ciphertext base64url>
//
// The key is 32 bytes, base64. Without it nothing can be encrypted or decrypted (fail closed).

const VERSION = 'v1';

export interface SignSecretBox {
  /** The key variable this box reads (e.g. SIGN_CLOUD_TOKEN_KEY). */
  readonly keyEnv: string;
  available(env?: NodeJS.ProcessEnv): boolean;
  encrypt(plaintext: string, env?: NodeJS.ProcessEnv): string;
  decrypt(stored: string, env?: NodeJS.ProcessEnv): string;
}

function keyOf(keyEnv: string, env: NodeJS.ProcessEnv): Buffer | null {
  const raw = env[keyEnv];
  if (raw === undefined || raw.trim() === '') return null;
  const k = Buffer.from(raw.trim(), 'base64');
  return k.length === 32 ? k : null;
}

/**
 * A box bound to one key variable. `formatLabel` names the value in the "unrecognised … format"
 * error (kept from each old copy).
 */
export function signSecretBox(keyEnv: string, formatLabel: string): SignSecretBox {
  const required = (env: NodeJS.ProcessEnv): Buffer => {
    const k = keyOf(keyEnv, env);
    if (k === null) throw new Error(`${keyEnv} is not configured`);
    return k;
  };
  return {
    keyEnv,
    available: (env = process.env) => keyOf(keyEnv, env) !== null,
    encrypt: (plaintext, env = process.env) => {
      const k = required(env);
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', k, iv);
      const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      return [VERSION, iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
    },
    decrypt: (stored, env = process.env) => {
      const k = required(env);
      const [v, iv, tag, ct] = stored.split('.');
      if (v !== VERSION || iv === undefined || tag === undefined || ct === undefined) throw new Error(`unrecognised ${formatLabel} format`);
      const decipher = createDecipheriv('aes-256-gcm', k, Buffer.from(iv, 'base64url'));
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
    },
  };
}

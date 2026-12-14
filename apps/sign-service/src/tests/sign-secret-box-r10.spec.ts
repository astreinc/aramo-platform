import { describe, expect, it } from 'vitest';

import { cloudTokenKeyAvailable, decryptCloudToken, encryptCloudToken } from '../app/cloud-storage/cloud-token-crypto.js';
import { decryptWebhookSecret, encryptWebhookSecret, webhookSecretsAvailable } from '../app/integrations/webhook-secrets.js';
import { decryptPushToken, encryptPushToken, pushTokenKeyAvailable } from '../app/push/push-token-crypto.js';
import { signSecretBox } from '../app/sign-secret-box.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-10 — the three AES-GCM copies are
// one helper now. The vectors below were produced by the OLD copies (before the merge) with fixed
// keys: values already stored in production must still decrypt, each under its own key variable.

const K1 = Buffer.alloc(32, 1).toString('base64');
const K2 = Buffer.alloc(32, 2).toString('base64');
const K3 = Buffer.alloc(32, 3).toString('base64');

const OLD_CLOUD = 'v1.RFovXDBu03T2mtOO.4nsFqdghR46-r9DKsHYLVA.RrI_-brjnKKKjopfWvUP0_3aP8c';
const OLD_WEBHOOK = 'v1.aOVlNmDBskOfZkW1.Bol2FuiiVShyVq8jRGoU2A.36WDIVd2NAgdF4za5YHfAvvqhg';
const OLD_PUSH = 'v1.6eO4C6SYvGGw5Z9g.e6xp7Sl-OdK58CYqe3KgwQ.52M_31NoF3NEnlAM7lUd4HXeZRV02cdWGpc6';

describe('R-10 one Sign AES-GCM helper — byte compatibility with the old copies', () => {
  it('decrypts a cloud token written by the old cloud-token-crypto (SIGN_CLOUD_TOKEN_KEY)', () => {
    expect(decryptCloudToken(OLD_CLOUD, { SIGN_CLOUD_TOKEN_KEY: K1 })).toBe('cloud-token-vector-1');
  });

  it('decrypts a webhook secret written by the old webhook-secrets (SIGN_WEBHOOK_SECRET_KEY)', () => {
    expect(decryptWebhookSecret(OLD_WEBHOOK, { SIGN_WEBHOOK_SECRET_KEY: K2 })).toBe('whs_vector-secret-2');
  });

  it('decrypts a push token written by the old push-token-crypto (SIGN_PUSH_TOKEN_KEY)', () => {
    expect(decryptPushToken(OLD_PUSH, { SIGN_PUSH_TOKEN_KEY: K3 })).toBe('ExponentPushToken[vector-3]');
  });

  it('each caller keeps its own key variable: another key variable does not open its values', () => {
    expect(() => decryptCloudToken(OLD_CLOUD, { SIGN_WEBHOOK_SECRET_KEY: K1 })).toThrow('SIGN_CLOUD_TOKEN_KEY is not configured');
    expect(() => decryptWebhookSecret(OLD_WEBHOOK, { SIGN_PUSH_TOKEN_KEY: K2 })).toThrow('SIGN_WEBHOOK_SECRET_KEY is not configured');
    expect(() => decryptPushToken(OLD_PUSH, { SIGN_CLOUD_TOKEN_KEY: K3 })).toThrow('SIGN_PUSH_TOKEN_KEY is not configured');
    // The right variable with the wrong key fails the GCM tag.
    expect(() => decryptCloudToken(OLD_CLOUD, { SIGN_CLOUD_TOKEN_KEY: K2 })).toThrow();
  });

  it('round-trips through each binding and keeps the v1 envelope (4 dot-separated parts)', () => {
    const c = encryptCloudToken('a', { SIGN_CLOUD_TOKEN_KEY: K1 });
    const w = encryptWebhookSecret('b', { SIGN_WEBHOOK_SECRET_KEY: K2 });
    const p = encryptPushToken('c', { SIGN_PUSH_TOKEN_KEY: K3 });
    for (const s of [c, w, p]) {
      expect(s.split('.')).toHaveLength(4);
      expect(s.startsWith('v1.')).toBe(true);
    }
    expect(decryptCloudToken(c, { SIGN_CLOUD_TOKEN_KEY: K1 })).toBe('a');
    expect(decryptWebhookSecret(w, { SIGN_WEBHOOK_SECRET_KEY: K2 })).toBe('b');
    expect(decryptPushToken(p, { SIGN_PUSH_TOKEN_KEY: K3 })).toBe('c');
  });

  it('availability follows each key variable (32 bytes only)', () => {
    expect(cloudTokenKeyAvailable({ SIGN_CLOUD_TOKEN_KEY: K1 })).toBe(true);
    expect(webhookSecretsAvailable({ SIGN_WEBHOOK_SECRET_KEY: K2 })).toBe(true);
    expect(pushTokenKeyAvailable({ SIGN_PUSH_TOKEN_KEY: K3 })).toBe(true);
    expect(cloudTokenKeyAvailable({ SIGN_CLOUD_TOKEN_KEY: Buffer.alloc(16, 1).toString('base64') })).toBe(false);
    expect(pushTokenKeyAvailable({})).toBe(false);
  });

  it('keeps each old copy\'s format error text', () => {
    expect(() => decryptCloudToken('v2.x.y.z', { SIGN_CLOUD_TOKEN_KEY: K1 })).toThrow('unrecognised cloud token format');
    expect(() => decryptWebhookSecret('nope', { SIGN_WEBHOOK_SECRET_KEY: K2 })).toThrow('unrecognised secret format');
    expect(() => decryptPushToken('v1.a', { SIGN_PUSH_TOKEN_KEY: K3 })).toThrow('unrecognised push token format');
  });

  it('a box built for any key variable opens the same v1 envelope', () => {
    const box = signSecretBox('SIGN_CLOUD_TOKEN_KEY', 'cloud token');
    expect(box.keyEnv).toBe('SIGN_CLOUD_TOKEN_KEY');
    expect(box.decrypt(OLD_CLOUD, { SIGN_CLOUD_TOKEN_KEY: K1 })).toBe('cloud-token-vector-1');
  });
});

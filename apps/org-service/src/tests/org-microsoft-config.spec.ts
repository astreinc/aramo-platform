import { generateKeyPairSync } from 'node:crypto';

import { afterEach, describe, expect, it } from 'vitest';

import { parseOrgMicrosoftAppCredential } from '../app/microsoft/microsoft-app-credential.source.js';
import { orgMicrosoftConfigFromEnv } from '../app/microsoft/microsoft-config.js';
import { OrgMicrosoftConnectionController } from '../app/microsoft/microsoft-connection.controller.js';
import { tokenTenantId } from '../app/microsoft/microsoft-graph.client.js';

import { ADMIN_AUTH, MS_TENANT, fakeMsToken, harness, setMicrosoftEnv } from './support/org-microsoft-fakes.js';

// Phase 3 R-3 / R-5 — configuration, the credential format (never on disk), the consumer rule.

const SAVED = { ...process.env };
afterEach(() => {
  process.env = { ...SAVED };
});

describe('orgMicrosoftConfigFromEnv', () => {
  it('defaults the callback to https://sign.aramo.ai/v1/org/microsoft/callback and the secret id to aramo/<env>/org/microsoft-app', () => {
    setMicrosoftEnv({ ORG_MICROSOFT_PUBLIC_BASE_URL: undefined, ARAMO_ENV: 'prod' });
    const c = orgMicrosoftConfigFromEnv();
    expect(c.callbackUrl).toBe('https://sign.aramo.ai/v1/org/microsoft/callback');
    expect(c.signHost).toBe('sign.aramo.ai');
    expect(c.rootDomain).toBe('aramo.ai');
    expect(c.secretId).toBe('aramo/prod/org/microsoft-app');
  });

  it('a non-prod base is honoured; a malformed or plain-http base falls back to the default', () => {
    setMicrosoftEnv({ ORG_MICROSOFT_PUBLIC_BASE_URL: 'https://sign.staging.aramo.ai/' });
    expect(orgMicrosoftConfigFromEnv()).toMatchObject({ callbackUrl: 'https://sign.staging.aramo.ai/v1/org/microsoft/callback', rootDomain: 'staging.aramo.ai' });
    setMicrosoftEnv({ ORG_MICROSOFT_PUBLIC_BASE_URL: 'http://evil.example.com' });
    expect(orgMicrosoftConfigFromEnv().publicBaseUrl).toBe('https://sign.aramo.ai');
    setMicrosoftEnv({ ORG_MICROSOFT_PUBLIC_BASE_URL: 'not a url' });
    expect(orgMicrosoftConfigFromEnv().publicBaseUrl).toBe('https://sign.aramo.ai');
  });
});

describe('parseOrgMicrosoftAppCredential (Secrets Manager JSON)', () => {
  const key = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
  const x509 = (): { fingerprint: string } => ({ fingerprint: 'AB:'.repeat(19) + 'AB' });

  it('reads the key and derives x5t from the certificate thumbprint (or a given thumbprint)', () => {
    const fromCert = parseOrgMicrosoftAppCredential(JSON.stringify({ private_key_pem: key, certificate_pem: 'CERT' }), x509);
    expect(fromCert.x5t).toBe(Buffer.from('ab'.repeat(20), 'hex').toString('base64url'));
    expect(parseOrgMicrosoftAppCredential(JSON.stringify({ private_key_pem: key, thumbprint_sha1: 'cd'.repeat(20) }), x509).x5t).toBe(Buffer.from('cd'.repeat(20), 'hex').toString('base64url'));
  });

  it('refuses a malformed secret with a reason that carries no secret material', () => {
    for (const [s, reason] of [['nope', 'not_json'], [JSON.stringify({}), 'no_private_key'], [JSON.stringify({ private_key_pem: key }), 'no_thumbprint']] as const) {
      try {
        parseOrgMicrosoftAppCredential(s, x509);
        expect.unreachable();
      } catch (e) {
        expect((e as Error).message).toContain(reason);
        expect((e as Error).message).not.toContain('PRIVATE KEY');
      }
    }
  });
});

describe('tokenTenantId', () => {
  it('reads tid from a JWT-shaped token; null otherwise', () => {
    expect(tokenTenantId(fakeMsToken(MS_TENANT, 'x'))).toBe(MS_TENANT);
    expect(tokenTenantId('opaque')).toBeNull();
  });
});

describe('OrgMicrosoftConnectionController — consumers org or sign only', () => {
  it('a recruiter, platform or portal session is refused 403 consumer_not_allowed', async () => {
    setMicrosoftEnv();
    const controller = new OrgMicrosoftConnectionController(harness().service);
    for (const consumer_type of ['recruiter', 'platform', 'portal', 'ingestion']) {
      await expect(controller.status({ ...ADMIN_AUTH, consumer_type } as never, 'r')).rejects.toMatchObject({ code: 'INSUFFICIENT_PERMISSIONS', context: { details: { reason: 'consumer_not_allowed' } } });
    }
    for (const consumer_type of ['org', 'sign']) {
      expect((await controller.status({ ...ADMIN_AUTH, consumer_type } as never, 'r')).available).toBe(true);
    }
  });
});

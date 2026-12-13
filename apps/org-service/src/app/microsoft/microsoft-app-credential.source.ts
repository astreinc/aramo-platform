import { X509Certificate } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { secretsManagerClientConfig } from '@aramo/common';

import { orgMicrosoftConfigFromEnv } from './microsoft-config.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-5 — custody of the ONE "Aramo" app
// credential: a certificate in AWS Secrets Manager at aramo/<env>/org/microsoft-app, read by
// org-service only, held in memory, NEVER written to disk and never logged. (org-service may not
// import the scope:ats secret ports of libs/integration, so this is its own small reader.)
//
// The secret is a JSON string:
//   { "private_key_pem": "-----BEGIN PRIVATE KEY-----…", "certificate_pem": "-----BEGIN CERTIFICATE-----…" }
// "certificate_pem" gives the x5t thumbprint; "thumbprint_sha1" (40 hex characters) may be given
// instead. IAM for aramo/<env>/org/* is a Terraform change run from the Mac by the PO.

export interface OrgMicrosoftAppCredential {
  private_key_pem: string;
  /** base64url of the certificate's SHA-1 thumbprint (the JWT x5t header). */
  x5t: string;
}

export interface OrgMicrosoftAppCredentialSource {
  get(): Promise<OrgMicrosoftAppCredential>;
}

export const ORG_MICROSOFT_APP_CREDENTIAL_SOURCE = Symbol('ORG_MICROSOFT_APP_CREDENTIAL_SOURCE');

/** Thrown when the credential cannot be read or parsed (message carries no secret material). */
export class OrgMicrosoftCredentialUnavailableError extends Error {
  constructor(reason: string) {
    super(`organization Microsoft app credential unavailable: ${reason}`);
  }
}

export function parseOrgMicrosoftAppCredential(secretString: string, x509: (pem: string) => { fingerprint: string }): OrgMicrosoftAppCredential {
  let raw: unknown;
  try {
    raw = JSON.parse(secretString);
  } catch {
    throw new OrgMicrosoftCredentialUnavailableError('not_json');
  }
  const o = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const key = o['private_key_pem'];
  if (typeof key !== 'string' || !key.includes('PRIVATE KEY')) throw new OrgMicrosoftCredentialUnavailableError('no_private_key');
  let hex: string | null = null;
  if (typeof o['thumbprint_sha1'] === 'string' && /^[0-9a-fA-F]{40}$/.test(o['thumbprint_sha1'])) {
    hex = o['thumbprint_sha1'];
  } else if (typeof o['certificate_pem'] === 'string') {
    try {
      hex = x509(o['certificate_pem']).fingerprint.replace(/:/g, '');
    } catch {
      throw new OrgMicrosoftCredentialUnavailableError('bad_certificate');
    }
  }
  if (hex === null || !/^[0-9a-fA-F]{40}$/.test(hex)) throw new OrgMicrosoftCredentialUnavailableError('no_thumbprint');
  return { private_key_pem: key, x5t: Buffer.from(hex, 'hex').toString('base64url') };
}

@Injectable()
export class SecretsManagerOrgMicrosoftCredentialSource implements OrgMicrosoftAppCredentialSource {
  private readonly logger = new Logger(SecretsManagerOrgMicrosoftCredentialSource.name);
  private cached: Promise<OrgMicrosoftAppCredential> | null = null;
  private client: SecretsManagerClient | null = null;

  async get(): Promise<OrgMicrosoftAppCredential> {
    if (this.cached === null) {
      this.cached = this.load().catch((e: unknown) => {
        this.cached = null; // a failed read is retried on the next request, never cached
        throw e;
      });
    }
    return this.cached;
  }

  private async load(): Promise<OrgMicrosoftAppCredential> {
    const { secretId } = orgMicrosoftConfigFromEnv();
    this.client ??= new SecretsManagerClient(secretsManagerClientConfig());
    let secret: string | undefined;
    try {
      const out = await this.client.send(new GetSecretValueCommand({ SecretId: secretId }));
      secret = out.SecretString;
    } catch (e) {
      this.logger.warn(`secret read failed (${e instanceof Error ? e.name : 'error'})`);
      throw new OrgMicrosoftCredentialUnavailableError('secret_read_failed');
    }
    if (secret === undefined || secret.length === 0) throw new OrgMicrosoftCredentialUnavailableError('empty_secret');
    return parseOrgMicrosoftAppCredential(secret, (pem) => new X509Certificate(pem));
  }
}

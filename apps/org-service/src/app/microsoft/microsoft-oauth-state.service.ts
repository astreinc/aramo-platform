import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';
import { OrgIntegrationPrismaService } from '@aramo/org-connections-store';
import { v7 as uuidv7 } from 'uuid';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-3 — the single-use OAuth state of a
// connect / site grant / site removal round trip.
//   - The state value is 32 random bytes (base64url) handed to Microsoft; only its SHA-256 digest is
//     stored (org_integration."MicrosoftOAuthState".state_digest).
//   - The PKCE verifier is AES-256-GCM encrypted under a key derived (HKDF-SHA256) from the state
//     value itself: the row alone cannot complete a sign-in, and no extra key needs custody.
//   - It is bound to the Aramo tenant and the admin who started it, lasts 10 minutes, and is marked
//     used on first use (an atomic update that only succeeds once): a replay is refused.

export const ORG_MICROSOFT_STATE_TTL_MS = 10 * 60_000;

// Amendment A1-1 — CONSENT_PROOF: the one-time sign-in after the admin consent that proves the tenant.
export type OrgMicrosoftStateKind = 'CONSENT' | 'CONSENT_PROOF' | 'SITE_GRANT' | 'SITE_REMOVE';
export type OrgMicrosoftReturnTo = 'org' | 'sign';

export interface OrgMicrosoftStateRow {
  id: string;
  tenant_id: string;
  user_id: string;
  kind: string;
  return_to: string;
  site_url: string | null;
  site_id: string | null;
  site_display_name: string | null;
  pkce_verifier_enc: string | null;
  nonce_digest?: string | null;
  consent_ms_tenant_id?: string | null;
  expires_at: Date;
  used_at: Date | null;
}

/** The single-use state refused: unknown / already used (state_invalid) or expired (state_expired). */
export class OrgMicrosoftStateError extends Error {
  constructor(readonly reason: 'state_invalid' | 'state_expired', readonly tenantId: string | null, readonly returnTo: OrgMicrosoftReturnTo | null) {
    super(reason);
  }
}

export interface OrgMicrosoftStateStore {
  microsoftOAuthState: {
    create(args: { data: Record<string, unknown> }): Promise<unknown>;
    findUnique(args: { where: { state_digest: string } }): Promise<OrgMicrosoftStateRow | null>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
  };
}

export function stateDigest(state: string): string {
  return createHash('sha256').update(state, 'utf8').digest('hex');
}

function verifierKey(state: string): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(state, 'utf8'), Buffer.from('aramo-org-microsoft-state'), Buffer.from('pkce-verifier-v1'), 32));
}

export function encryptVerifier(state: string, verifier: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', verifierKey(state), iv);
  const ct = Buffer.concat([cipher.update(verifier, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64url');
}

export function decryptVerifier(state: string, enc: string): string {
  const raw = Buffer.from(enc, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', verifierKey(state), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}

@Injectable()
export class OrgMicrosoftOAuthStateService {
  constructor(@Inject(OrgIntegrationPrismaService) private readonly db: OrgMicrosoftStateStore) {}

  async create(input: {
    tenant_id: string;
    user_id: string;
    kind: OrgMicrosoftStateKind;
    return_to: OrgMicrosoftReturnTo;
    site_url?: string | null;
    site_id?: string | null;
    site_display_name?: string | null;
    pkce: boolean;
    /** A1-1 — CONSENT_PROOF: the tenant the consent returned; a nonce is generated and only its digest stored. */
    consent_ms_tenant_id?: string | null;
    nowMs?: number;
  }): Promise<{ state: string; code_verifier: string | null; nonce: string | null }> {
    const state = randomBytes(32).toString('base64url');
    const code_verifier = input.pkce ? randomBytes(48).toString('base64url') : null;
    const nonce = input.kind === 'CONSENT_PROOF' ? randomBytes(32).toString('base64url') : null;
    const now = input.nowMs ?? Date.now();
    await this.db.microsoftOAuthState.create({
      data: {
        id: uuidv7(),
        state_digest: stateDigest(state),
        tenant_id: input.tenant_id,
        user_id: input.user_id,
        kind: input.kind,
        return_to: input.return_to,
        site_url: input.site_url ?? null,
        site_id: input.site_id ?? null,
        site_display_name: input.site_display_name ?? null,
        pkce_verifier_enc: code_verifier === null ? null : encryptVerifier(state, code_verifier),
        ...(input.kind === 'CONSENT_PROOF'
          ? { nonce_digest: nonce === null ? null : stateDigest(nonce), consent_ms_tenant_id: input.consent_ms_tenant_id ?? null }
          : {}),
        expires_at: new Date(now + ORG_MICROSOFT_STATE_TTL_MS),
      },
    });
    return { state, code_verifier, nonce };
  }

  /** Consumes the state once. Throws OrgMicrosoftStateError when unknown, used or expired. */
  async consume(state: string | undefined, nowMs: number = Date.now()): Promise<{ row: OrgMicrosoftStateRow; code_verifier: string | null }> {
    if (typeof state !== 'string' || state.length < 32 || state.length > 128) throw new OrgMicrosoftStateError('state_invalid', null, null);
    const row = await this.db.microsoftOAuthState.findUnique({ where: { state_digest: stateDigest(state) } });
    if (row === null) throw new OrgMicrosoftStateError('state_invalid', null, null);
    const returnTo: OrgMicrosoftReturnTo = row.return_to === 'org' ? 'org' : 'sign';
    if (row.used_at !== null) throw new OrgMicrosoftStateError('state_invalid', row.tenant_id, returnTo);
    if (row.expires_at.getTime() <= nowMs) throw new OrgMicrosoftStateError('state_expired', row.tenant_id, returnTo);
    const claimed = await this.db.microsoftOAuthState.updateMany({
      where: { id: row.id, used_at: null, expires_at: { gt: new Date(nowMs) } },
      data: { used_at: new Date(nowMs) },
    });
    if (claimed.count !== 1) throw new OrgMicrosoftStateError('state_invalid', row.tenant_id, returnTo);
    let code_verifier: string | null = null;
    if (row.pkce_verifier_enc !== null) {
      try {
        code_verifier = decryptVerifier(state, row.pkce_verifier_enc);
      } catch {
        throw new OrgMicrosoftStateError('state_invalid', row.tenant_id, returnTo);
      }
    }
    return { row, code_verifier };
  }
}

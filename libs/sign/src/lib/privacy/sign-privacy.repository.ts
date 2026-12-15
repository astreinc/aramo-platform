import { Injectable } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service.js';

import { SignLegacyRenderArchiveRepository } from './sign-legacy-render-archive.repository.js';

// Aramo-Sign-Mobile-Amendment-M-A7 §3.2 — the Sign data of one privacy-request
// subject: the counts-only inventory and the two Sign-side reads/writes the
// execution needs beyond the existing purges.
//
//   inventory          counts only, never row contents (DATA_INVENTORY evidence)
//   revokeSignSessions every Sign native device session of (user, tenant) and every
//                      Sign refresh token (browser 'sign' and native 'sign_native')
//                      of (user, tenant) is revoked; nothing of another product is
//                      touched. Idempotent.
//   draftEnvelopeIds   the never-sent (DRAFT, not yet deleted) envelopes the user
//                      created in the tenant — deleted with their stored objects by
//                      the caller through the existing draft-delete path.
//   removeRecipientBindings  M-A8 §3.3 — the user's recipient-inbox bindings (claims
//                      of envelopes sent to them, in any sender tenant) are deleted.
//                      The Signer rows and the evidence of those envelopes stay.
//
// The auth_storage tables live in the same database (written by auth-service); a
// database without them (an isolated Sign test database) reports null counts.

export interface SignPrivacyInventory {
  native_sessions_active: number | null;
  refresh_tokens_active: number | null;
  saved_signatures: number;
  contacts: number;
  push_devices: number;
  notifications: number;
  notification_preferences: number;
  // Aramo Sign Mobile M-A12 W1-E / W1-F — the Sign profile, settings, app-issue metadata
  // and template favorites (the user's own data, in deletion scope).
  sign_profiles: number;
  sign_settings: number;
  app_issue_reports: number;
  template_favorites: number;
  // SIGN-FREE-PARITY-1 S7 — the user's own folders.
  folders: number;
  // SIGN-FREE-PARITY-1 S6 — connected cloud storage accounts (deletion scope).
  cloud_connections: number;
  draft_envelopes: number;
  sent_envelopes: number;
  completed_envelopes: number;
  // Documents Amendment A4-1 — the subject's rows in Sign's archive of the pre-A2 render records
  // (sign."LegacyRenderRecord"): rows of legacy documents the subject created. Counts only.
  legacy_render_records: number;
  signer_records: number;
  signer_sender_organizations: number;
}

export const SIGN_NATIVE_CONSUMER = 'sign';
export const SIGN_REFRESH_CONSUMERS = ['sign', 'sign_native'] as const;

type Count = Array<{ n: bigint | number }>;
const num = (rows: Count): number => Number(rows[0]?.n ?? 0);

@Injectable()
export class SignPrivacyRepository {
  constructor(private readonly prisma: PrismaService) {}

  private async authStoragePresent(): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ present: boolean }>>`
      SELECT to_regclass('auth_storage."NativeDeviceSession"') IS NOT NULL AND to_regclass('auth_storage."RefreshToken"') IS NOT NULL AS present`;
    return rows[0]?.present === true;
  }

  /** Counts only. `subject` may be absent (an email with no account: signer records only). */
  async inventory(input: { subject: { tenant_id: string; user_id: string } | null; email: string | null }): Promise<SignPrivacyInventory> {
    const s = input.subject;
    const auth = s !== null && (await this.authStoragePresent());
    const zero = 0;
    const [sessions, tokens] = auth && s !== null
      ? await Promise.all([
          this.prisma.$queryRaw<Count>`SELECT count(*) AS n FROM auth_storage."NativeDeviceSession" WHERE user_id = ${s.user_id}::uuid AND tenant_id = ${s.tenant_id}::uuid AND consumer_type = ${SIGN_NATIVE_CONSUMER} AND revoked_at IS NULL`,
          this.prisma.$queryRaw<Count>`SELECT count(*) AS n FROM auth_storage."RefreshToken" WHERE user_id = ${s.user_id}::uuid AND tenant_id = ${s.tenant_id}::uuid AND consumer_type IN ('sign', 'sign_native') AND revoked_at IS NULL AND expires_at > now()`,
        ])
      : [null, null];
    const owned = s === null
      ? { saved_signatures: zero, contacts: zero, push_devices: zero, notifications: zero, notification_preferences: zero, sign_profiles: zero, sign_settings: zero, app_issue_reports: zero, template_favorites: zero, folders: zero, cloud_connections: zero, draft_envelopes: zero, sent_envelopes: zero, completed_envelopes: zero, legacy_render_records: zero }
      : {
          saved_signatures: await this.prisma.signSavedSignature.count({ where: { tenant_id: s.tenant_id, user_id: s.user_id } }),
          contacts: await this.prisma.signContact.count({ where: { tenant_id: s.tenant_id, owner_user_id: s.user_id } }),
          push_devices: await this.prisma.signPushDevice.count({ where: { tenant_id: s.tenant_id, user_id: s.user_id } }),
          notifications: await this.prisma.signUserNotification.count({ where: { tenant_id: s.tenant_id, user_id: s.user_id } }),
          notification_preferences: await this.prisma.signNotificationPreference.count({ where: { tenant_id: s.tenant_id, user_id: s.user_id } }),
          sign_profiles: await this.prisma.signUserProfile.count({ where: { tenant_id: s.tenant_id, user_id: s.user_id } }),
          sign_settings: await this.prisma.signUserSettings.count({ where: { tenant_id: s.tenant_id, user_id: s.user_id } }),
          app_issue_reports: await this.prisma.signAppIssueReport.count({ where: { tenant_id: s.tenant_id, user_id: s.user_id } }),
          template_favorites: await this.prisma.signUserFavorite.count({ where: { tenant_id: s.tenant_id, user_id: s.user_id } }),
          folders: await this.prisma.signUserFolder.count({ where: { tenant_id: s.tenant_id, owner_user_id: s.user_id } }),
          cloud_connections: await this.prisma.signCloudConnection.count({ where: { tenant_id: s.tenant_id, user_id: s.user_id } }),
          draft_envelopes: await this.prisma.signatureEnvelope.count({ where: { tenant_id: s.tenant_id, created_by: s.user_id, status: 'DRAFT', deleted_at: null } }),
          sent_envelopes: await this.prisma.signatureEnvelope.count({ where: { tenant_id: s.tenant_id, created_by: s.user_id, status: { notIn: ['DRAFT', 'COMPLETED'] } } }),
          completed_envelopes: await this.prisma.signatureEnvelope.count({ where: { tenant_id: s.tenant_id, created_by: s.user_id, status: 'COMPLETED' } }),
          legacy_render_records: await new SignLegacyRenderArchiveRepository(this.prisma).countForSubject(s),
        };
    let signer_records = 0;
    let signer_sender_organizations = 0;
    if (input.email !== null) {
      const email = input.email.trim().toLowerCase();
      signer_records = num(await this.prisma.$queryRaw<Count>`SELECT count(*) AS n FROM "sign"."Signer" WHERE lower(email) = ${email}`);
      signer_sender_organizations = num(await this.prisma.$queryRaw<Count>`SELECT count(DISTINCT tenant_id) AS n FROM "sign"."Signer" WHERE lower(email) = ${email}`);
    }
    return {
      native_sessions_active: sessions === null ? null : num(sessions),
      refresh_tokens_active: tokens === null ? null : num(tokens),
      ...owned,
      signer_records,
      signer_sender_organizations,
    };
  }

  /**
   * D-7(b) S3b — the M-A8 §3.2 (g) G_PRESERVED counts (what a deletion preserves; never whether it runs),
   * read from Sign's own tables. Moved from the identity-owned inspector, which read them by raw SQL on
   * the sign schema; the SQL is unchanged.
   */
  async preservedCounts(input: { tenant_id: string; user_id: string; email: string }): Promise<{ agreements_awaiting_user: number; agreements_sent_open: number; completed_agreements: number; signed_signer_records: number }> {
    const { tenant_id, user_id } = input;
    const email = input.email.trim().toLowerCase();
    return {
      agreements_awaiting_user: num(
        await this.prisma.$queryRaw<Count>`
          SELECT count(DISTINCT s.envelope_id) AS n FROM "sign"."Signer" s JOIN "sign"."SignatureEnvelope" v ON v.id = s.envelope_id
           WHERE (s.bound_user_id = ${user_id}::uuid OR lower(s.email) = ${email})
             AND s.status IN ('PENDING', 'VIEWED') AND v.status IN ('SENT', 'IN_PROGRESS')`,
      ),
      agreements_sent_open: num(
        await this.prisma.$queryRaw<Count>`SELECT count(*) AS n FROM "sign"."SignatureEnvelope" WHERE tenant_id = ${tenant_id}::uuid AND created_by = ${user_id}::uuid AND status IN ('SENT', 'IN_PROGRESS')`,
      ),
      completed_agreements: num(
        await this.prisma.$queryRaw<Count>`SELECT count(*) AS n FROM "sign"."SignatureEnvelope" WHERE tenant_id = ${tenant_id}::uuid AND created_by = ${user_id}::uuid AND status = 'COMPLETED'`,
      ),
      signed_signer_records: num(
        await this.prisma.$queryRaw<Count>`SELECT count(*) AS n FROM "sign"."Signer" WHERE (bound_user_id = ${user_id}::uuid OR lower(email) = ${email}) AND status = 'SIGNED'`,
      ),
    };
  }

  /** Revokes every Sign session and Sign refresh token of (user, tenant). Idempotent; counts only. */
  async revokeSignSessions(input: { tenant_id: string; user_id: string; reason: string }): Promise<{ device_sessions_revoked: number | null; refresh_tokens_revoked: number | null }> {
    if (!(await this.authStoragePresent())) return { device_sessions_revoked: null, refresh_tokens_revoked: null };
    return this.prisma.$transaction(async (tx) => {
      const sessions = await tx.$executeRaw`
        UPDATE auth_storage."NativeDeviceSession" SET revoked_at = now(), revoke_reason = ${input.reason}
         WHERE user_id = ${input.user_id}::uuid AND tenant_id = ${input.tenant_id}::uuid AND consumer_type = ${SIGN_NATIVE_CONSUMER} AND revoked_at IS NULL`;
      const tokens = await tx.$executeRaw`
        UPDATE auth_storage."RefreshToken" SET revoked_at = now(), updated_at = now()
         WHERE user_id = ${input.user_id}::uuid AND tenant_id = ${input.tenant_id}::uuid AND consumer_type IN ('sign', 'sign_native') AND revoked_at IS NULL`;
      return { device_sessions_revoked: sessions, refresh_tokens_revoked: tokens };
    });
  }

  /** The user's never-sent drafts in the tenant (ids only). */
  async draftEnvelopeIds(input: { tenant_id: string; user_id: string }): Promise<string[]> {
    const rows = await this.prisma.signatureEnvelope.findMany({
      where: { tenant_id: input.tenant_id, created_by: input.user_id, status: 'DRAFT', deleted_at: null },
      select: { id: true },
      orderBy: { created_at: 'asc' },
    });
    return rows.map((r) => r.id);
  }

  /** M-A8 §3.3 — deletes the user's recipient-inbox bindings (Signer rows untouched). Idempotent; count only. */
  async removeRecipientBindings(input: { tenant_id: string; user_id: string }): Promise<number> {
    const r = await this.prisma.signRecipientBinding.deleteMany({ where: { user_id: input.user_id, user_tenant_id: input.tenant_id } });
    return r.count;
  }
}

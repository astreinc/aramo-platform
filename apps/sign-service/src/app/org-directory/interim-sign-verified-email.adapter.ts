import { Inject, Injectable } from '@nestjs/common';
import { PrismaService, type SignVerifiedEmailPort, type VerifiedEmailProof } from '@aramo/sign';

// ── INTERIM — MERGE DEPENDENCY (Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 / S5) ──
//
// SignVerifiedEmailPort's in-process binding. Its two reads are EXACTLY the statements libs/sign ran before
// R-6 (guest-saved-marks.repository.ts verifiedUserByEmail, recipient-inbox.repository.ts
// readVerifiedEmailProof), moved out of libs/sign unchanged. They join three owners' tables, so no single
// org-service contract can answer them, and the directive forbids reading the sign-in link tables through
// org-service:
//
//   identity."User"                 org-owned        → R-3 (users/by-id; a cross-tenant by-email read needs a
//                                                       ruling: users/by-email is narrowed to { user_id, is_active } — DV-4)
//   identity."ExternalIdentity",
//   identity."ExternalIdentityIdp"  auth-owned (R-2) → the auth-service link read contract (stream A,
//                                                       aramo-auth-s2s-v1): "the user's federated links (idp in
//                                                       google | microsoft | apple) whose email_snapshot equals
//                                                       an email, with created_at"
//   identity."PersonalSignupRequest" signup (D-5 (a)) → the org-service signup read once the signup flow moves
//                                                       into org-service (stream B): "the user owns a verified
//                                                       Personal signup for an email"
//
// This file is REPLACED (not kept as a fallback, R-7 "no leftover paths") when those contracts merge; until
// then it keeps today's exact answers. It runs on sign-service's own database login, which still holds the
// identity grants R-7 revokes last — so it must be replaced before the R-7 revoke ships.

// The Sign database client's raw read (its generated model types do not cross the @aramo/sign boundary).
type RawClient = { $queryRawUnsafe<T>(query: string, ...values: unknown[]): Promise<T> };

@Injectable()
export class InterimInProcessSignVerifiedEmailAdapter implements SignVerifiedEmailPort {
  private readonly prisma: RawClient;

  constructor(@Inject(PrismaService) prisma: PrismaService) {
    this.prisma = prisma as unknown as RawClient;
  }

  async verifiedUserByEmail(email: string): Promise<{ user_id: string; tenant_id: string } | null> {
    const normalized = email.trim().toLowerCase();
    if (normalized.length === 0) return null;
    const rows = await this.prisma.$queryRawUnsafe<Array<{ user_id: string; tenant_id: string | null }>>(
      `SELECT u.id::text AS user_id, u.tenant_id::text AS tenant_id
         FROM identity."User" u
        WHERE lower(btrim(u.email)) = $1
          AND u.is_active = true
          AND u.deactivated_at IS NULL
          AND (
            EXISTS (
              SELECT 1
                FROM identity."ExternalIdentity" e
                JOIN identity."ExternalIdentityIdp" p ON p.external_identity_id = e.id
               WHERE e.user_id = u.id
                 AND p.idp IN ('google', 'microsoft', 'apple')
                 AND e.email_snapshot IS NOT NULL
                 AND lower(btrim(e.email_snapshot)) = lower(btrim(u.email))
            )
            OR EXISTS (
              SELECT 1
                FROM identity."PersonalSignupRequest" s
               WHERE s.owner_user_id = u.id
                 AND s.email_verified_at IS NOT NULL
                 AND lower(btrim(s.email)) = lower(btrim(u.email))
            )
          )
        LIMIT 2`,
      normalized,
    );
    if (rows.length !== 1) return null;
    const r = rows[0];
    if (r === undefined || r.tenant_id === null) return null;
    return { user_id: r.user_id, tenant_id: r.tenant_id };
  }

  async verifiedEmailProof(user_id: string): Promise<VerifiedEmailProof | null> {
    const rows = await this.prisma.$queryRawUnsafe<Array<{ email: string; proven_at: Date }>>(
      `SELECT lower(btrim(u.email)) AS email, min(e.created_at) AS proven_at
         FROM identity."User" u
         JOIN identity."ExternalIdentity" e ON e.user_id = u.id
         JOIN identity."ExternalIdentityIdp" p ON p.external_identity_id = e.id
        WHERE u.id = $1::uuid
          AND u.is_active = true
          AND u.deactivated_at IS NULL
          AND p.idp IN ('google', 'microsoft', 'apple')
          AND e.email_snapshot IS NOT NULL
          AND lower(btrim(e.email_snapshot)) = lower(btrim(u.email))
        GROUP BY lower(btrim(u.email))`,
      user_id,
    );
    const r = rows[0];
    if (r === undefined || r.email.length === 0) return null;
    return { email: r.email, proven_at: r.proven_at };
  }
}

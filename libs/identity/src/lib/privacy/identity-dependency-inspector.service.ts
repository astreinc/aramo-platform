import { Inject, Injectable } from '@nestjs/common';
import {
  PLATFORM_ROLE_KEYS,
  IDENTITY_RETIREMENT_PORT,
  type IdentityPoolLookup,
  type IdentityRetirementPort,
} from '@aramo/identity-contracts';

import { PrismaService } from '../prisma/prisma.service.js';
import { TenantEntitlementReader } from '../tenant-entitlement-reader.service.js';


// Aramo-Sign-Mobile-Amendment-M-A8 §3.2 — the identity-owned dependency inspection
// that decides whether a Personal "Delete my account" may retire the Aramo identity.
// Computed at execution time, never cached. Codes, exactly as §3.2:
//
//   (a) A_OTHER_PRODUCT        the Personal tenant's capabilities other than core/sign
//   (b) B_OTHER_MEMBERSHIP     active memberships of the same User in any other tenant
//                              (defensive: the schema allows one; the check stays)
//   (c) C_SHARED_IDENTITY      another Aramo User sharing the Cognito subject, or holding
//                              a federated (ExternalIdentityIdp) link for the same email
//   (d) D_PLATFORM_ROLE        a platform role assignment held by the user
//   (e) E_COGNITO_POOL         Cognito pool state for the subject (through the identity
//                              retirement port): a linked provider in `identities`, or
//                              another pool user with the same email; a pool that cannot
//                              be read (not configured / failed) is NOT clear (fail closed)
//   (f) F_LEGAL_HOLD           Tenant.legal_hold or any ATS document artifact under legal hold
//                              in the tenant → the request returns to the queue
//   (g) G_PRESERVED            agreements awaiting this user and retained evidence — they
//                              affect what is preserved, never whether the account closes
//
// (a)–(e) are dependencies (retain path); (f) holds; (g) is informational. Sign tables are
// read by raw SQL when present in the database (an isolated identity test database has none:
// their counts are 0, the same posture as the Sign privacy repository's auth_storage reads).
//
// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-5 — the ATS owns its
// document data (ats_documents). The (f) ATS document check never reads another service's
// schema: the 'platform' scope asks the ATS through its private privacy read API — the caller
// passes that client as `ats_document_legal_holds` (platform-admin: AtsDocumentLegalHoldHttpClient,
// aramo-ats-privacy-s2s-v1). The 'platform' scope without it fails closed (throws); the 'sign'
// scope never makes the check (F-P4-1).

export const IDENTITY_DEPENDENCY_CODES = {
  a: 'A_OTHER_PRODUCT',
  b: 'B_OTHER_MEMBERSHIP',
  c: 'C_SHARED_IDENTITY',
  d: 'D_PLATFORM_ROLE',
  e: 'E_COGNITO_POOL',
  f: 'F_LEGAL_HOLD',
  g: 'G_PRESERVED',
} as const;

export type IdentityDependencyCode = (typeof IDENTITY_DEPENDENCY_CODES)['a' | 'b' | 'c' | 'd' | 'e'];

/** Capabilities that do not count as another product for a Personal Sign account. */
const SIGN_ONLY_CAPABILITIES: ReadonlySet<string> = new Set(['core', 'sign']);
export const COGNITO_PROVIDER = 'cognito';

export interface IdentityDependencyReport {
  /** (a)–(e) codes present; empty = no dependency. */
  dependencies: IdentityDependencyCode[];
  /** (f) — the request must wait. */
  legal_hold: boolean;
  /** No dependency and no legal hold: the identity may be retired. */
  retire_identity: boolean;
  /** (a) clear: the Personal Sign tenant may be closed. */
  may_close_tenant: boolean;
  a_other_products: string[];
  b_other_memberships: number;
  c_shared_identity_users: number;
  d_platform_roles: string[];
  e_cognito: { status: 'clear' | 'linked' | 'unverified'; pool: IdentityPoolLookup['status']; subject_found: boolean; linked_providers: number; other_users_same_email: number };
  f_legal_hold: { tenant: boolean; document_artifacts: number };
  g_preserved: { agreements_awaiting_user: number; agreements_sent_open: number; completed_agreements: number; signed_signer_records: number };
  /** The Cognito subject linked to the user (for the retirement step) — never evidence. */
  cognito_sub: string | null;
}

/**
 * Retention and Purge directive (ebd41d99) W9 / finding F-P4-1. 'platform' (default) reads
 * every schema it can see, as before. 'sign' is the scope for the Sign deletion path: it
 * never reads an ATS schema (Sign holds no grant on them), so (f) comes from
 * identity."Tenant".legal_hold alone and document_artifacts is 0.
 */
export interface IdentityDependencyInspectOptions {
  scope?: 'platform' | 'sign';
  /** Documents Amendment A3-5 — the ATS privacy read API client; required by the 'platform' scope. */
  ats_document_legal_holds?: AtsDocumentLegalHoldReader;
}

/**
 * Documents Amendment A3-5 (LOCKED) — the ATS's answer to "how many of this tenant's ATS document
 * artifacts are under legal hold". Fails closed: an unreachable or unconfigured ATS throws.
 */
export interface AtsDocumentLegalHoldReader {
  countOnLegalHold(tenant_id: string): Promise<number>;
}

type Count = Array<{ n: bigint | number }>;
const num = (rows: Count): number => Number(rows[0]?.n ?? 0);

@Injectable()
export class IdentityDependencyInspector {
  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: TenantEntitlementReader,
    @Inject(IDENTITY_RETIREMENT_PORT) private readonly pool: IdentityRetirementPort,
  ) {}

  private async present(table: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ present: boolean }>>`SELECT to_regclass(${table}) IS NOT NULL AS present`;
    return rows[0]?.present === true;
  }

  async inspect(user_id: string, tenant_id: string, opts: IdentityDependencyInspectOptions = {}): Promise<IdentityDependencyReport> {
    const signScope = opts.scope === 'sign';
    const user = await this.prisma.user.findUnique({ where: { id: user_id }, select: { email: true, tenant_id: true } });
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenant_id }, select: { legal_hold: true } });
    if (user === null || tenant === null || user.tenant_id !== tenant_id) throw new Error('identity_dependency_subject_not_in_tenant');
    const email = user.email.trim().toLowerCase();

    // (a)
    const caps = await this.entitlements.getCapabilities(tenant_id);
    const a_other_products = [...caps].filter((c) => !SIGN_ONLY_CAPABILITIES.has(c)).sort();

    // (b)
    const b_other_memberships = await this.prisma.userTenantMembership.count({ where: { user_id, tenant_id: { not: tenant_id }, is_active: true } });

    // (c)
    const links = await this.prisma.externalIdentity.findMany({ where: { user_id }, select: { provider: true, provider_subject: true, email_snapshot: true }, orderBy: { created_at: 'asc' } });
    const cognito_sub = links.find((l) => l.provider === COGNITO_PROVIDER)?.provider_subject ?? null;
    const sameSubject =
      links.length === 0
        ? 0
        : await this.prisma.externalIdentity.count({ where: { user_id: { not: user_id }, OR: links.map((l) => ({ provider: l.provider, provider_subject: l.provider_subject })) } });
    const emails = [...new Set([email, ...links.map((l) => (l.email_snapshot ?? '').trim().toLowerCase()).filter((e) => e !== '')])];
    const federatedSameEmail = num(
      await this.prisma.$queryRaw<Count>`
        SELECT count(DISTINCT e.user_id) AS n FROM "identity"."ExternalIdentity" e
          JOIN "identity"."ExternalIdentityIdp" p ON p.external_identity_id = e.id
         WHERE e.user_id <> ${user_id}::uuid AND lower(e.email_snapshot) = ANY(${emails}::text[])`,
    );
    const c_shared_identity_users = sameSubject + federatedSameEmail;

    // (d)
    const platformRoles = await this.prisma.userTenantMembershipRole.findMany({
      where: { membership: { user_id }, role: { key: { in: [...PLATFORM_ROLE_KEYS] } } },
      select: { role: { select: { key: true } } },
    });
    const d_platform_roles = [...new Set(platformRoles.map((r) => r.role.key))].sort();

    // (e)
    const lookup = await this.pool.lookup({ cognito_sub, email });

    // (f) — the ATS document check is skipped entirely in the Sign scope (F-P4-1); otherwise the
    // ATS answers it through its privacy read API (A3-5), never a read of its schema.
    let document_artifacts = 0;
    if (!signScope) {
      const ats = opts.ats_document_legal_holds;
      if (ats === undefined) throw new Error('identity_dependency_ats_legal_hold_reader_missing');
      document_artifacts = await ats.countOnLegalHold(tenant_id);
    }

    // (g)
    const g_preserved = { agreements_awaiting_user: 0, agreements_sent_open: 0, completed_agreements: 0, signed_signer_records: 0 };
    if ((await this.present('sign."SignatureEnvelope"')) && (await this.present('sign."Signer"'))) {
      g_preserved.agreements_awaiting_user = num(
        await this.prisma.$queryRaw<Count>`
          SELECT count(DISTINCT s.envelope_id) AS n FROM "sign"."Signer" s JOIN "sign"."SignatureEnvelope" v ON v.id = s.envelope_id
           WHERE (s.bound_user_id = ${user_id}::uuid OR lower(s.email) = ${email})
             AND s.status IN ('PENDING', 'VIEWED') AND v.status IN ('SENT', 'IN_PROGRESS')`,
      );
      g_preserved.agreements_sent_open = num(
        await this.prisma.$queryRaw<Count>`SELECT count(*) AS n FROM "sign"."SignatureEnvelope" WHERE tenant_id = ${tenant_id}::uuid AND created_by = ${user_id}::uuid AND status IN ('SENT', 'IN_PROGRESS')`,
      );
      g_preserved.completed_agreements = num(
        await this.prisma.$queryRaw<Count>`SELECT count(*) AS n FROM "sign"."SignatureEnvelope" WHERE tenant_id = ${tenant_id}::uuid AND created_by = ${user_id}::uuid AND status = 'COMPLETED'`,
      );
      g_preserved.signed_signer_records = num(
        await this.prisma.$queryRaw<Count>`SELECT count(*) AS n FROM "sign"."Signer" WHERE (bound_user_id = ${user_id}::uuid OR lower(email) = ${email}) AND status = 'SIGNED'`,
      );
    }

    return assembleIdentityDependencyReport({
      a_other_products,
      b_other_memberships,
      c_shared_identity_users,
      d_platform_roles,
      tenant_legal_hold: tenant.legal_hold,
      cognito_sub,
      pool: lookup,
      document_artifacts,
      g_preserved,
    });
  }
}

/** The parts of an inspection, wherever each is read (org-service, auth-service, the Cognito pool, Sign). */
export interface IdentityDependencyParts {
  a_other_products: string[];
  b_other_memberships: number;
  c_shared_identity_users: number;
  d_platform_roles: string[];
  tenant_legal_hold: boolean;
  cognito_sub: string | null;
  pool: IdentityPoolLookup;
  document_artifacts: number;
  g_preserved: IdentityDependencyReport['g_preserved'];
}

/**
 * The ONE rule that turns the parts into the report (M-A8 §3.2). D-7(b) S3b: the inspector above and
 * the callers that read the parts through contracts (sign-service execution, the platform preview:
 * org-service's privacy-requests/dependencies for (a) (b) (c) (d) + tenant hold, their own Cognito
 * pool lookup for (e), their own Sign counts for (g)) all assemble through it.
 */
export function assembleIdentityDependencyReport(p: IdentityDependencyParts): IdentityDependencyReport {
  const lookup = p.pool;
  const e_cognito: IdentityDependencyReport['e_cognito'] =
    lookup.status !== 'ok'
      ? { status: 'unverified', pool: lookup.status, subject_found: false, linked_providers: 0, other_users_same_email: 0 }
      : {
          status: lookup.linked_providers > 0 || lookup.other_users_same_email > 0 ? 'linked' : 'clear',
          pool: 'ok',
          subject_found: lookup.subject_found,
          linked_providers: lookup.linked_providers,
          other_users_same_email: lookup.other_users_same_email,
        };
  const legal_hold = p.tenant_legal_hold || p.document_artifacts > 0;
  const dependencies: IdentityDependencyCode[] = [];
  if (p.a_other_products.length > 0) dependencies.push(IDENTITY_DEPENDENCY_CODES.a);
  if (p.b_other_memberships > 0) dependencies.push(IDENTITY_DEPENDENCY_CODES.b);
  if (p.c_shared_identity_users > 0) dependencies.push(IDENTITY_DEPENDENCY_CODES.c);
  if (p.d_platform_roles.length > 0) dependencies.push(IDENTITY_DEPENDENCY_CODES.d);
  if (e_cognito.status !== 'clear') dependencies.push(IDENTITY_DEPENDENCY_CODES.e);
  return {
    dependencies,
    legal_hold,
    retire_identity: dependencies.length === 0 && !legal_hold,
    may_close_tenant: p.a_other_products.length === 0,
    a_other_products: p.a_other_products,
    b_other_memberships: p.b_other_memberships,
    c_shared_identity_users: p.c_shared_identity_users,
    d_platform_roles: p.d_platform_roles,
    e_cognito,
    f_legal_hold: { tenant: p.tenant_legal_hold, document_artifacts: p.document_artifacts },
    g_preserved: p.g_preserved,
    cognito_sub: p.cognito_sub,
  };
}

/** The report as counts and codes only (no subject, no email) — for request evidence. */
export function dependencyEvidence(r: IdentityDependencyReport): Record<string, unknown> {
  return {
    dependency_codes: r.dependencies,
    legal_hold: r.legal_hold,
    other_products: r.a_other_products,
    other_memberships: r.b_other_memberships,
    shared_identity_users: r.c_shared_identity_users,
    platform_roles: r.d_platform_roles.length,
    cognito_pool: { status: r.e_cognito.status, pool: r.e_cognito.pool, subject_found: r.e_cognito.subject_found, linked_providers: r.e_cognito.linked_providers, other_users_same_email: r.e_cognito.other_users_same_email },
    legal_hold_document_artifacts: r.f_legal_hold.document_artifacts,
    preserved: r.g_preserved,
  };
}

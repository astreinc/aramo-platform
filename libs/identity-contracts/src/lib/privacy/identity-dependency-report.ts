import type { IdentityPoolLookup } from './identity-retirement.port.js';

// Aramo-Sign-Mobile-Amendment-M-A8 §3.2 — the ONE rule that decides whether a Personal "Delete my account"
// may retire the Aramo identity, from its parts:
//
//   (a) A_OTHER_PRODUCT    the Personal tenant's capabilities other than core/sign
//   (b) B_OTHER_MEMBERSHIP active memberships of the same User in any other tenant
//   (c) C_SHARED_IDENTITY  another Aramo User sharing the Cognito subject or a federated link for the email
//   (d) D_PLATFORM_ROLE    a platform role assignment held by the user
//   (e) E_COGNITO_POOL     Cognito pool state for the subject; a pool that cannot be read is NOT clear
//   (f) F_LEGAL_HOLD       Tenant.legal_hold (or a document artifact hold) — the request returns to the queue
//   (g) G_PRESERVED        what is preserved — informational, never whether the account closes
//
// D-7(b) (LOCKED) R-7 / S6 — database-free, so it lives here: org-service answers (a) (b) (c) (d) and the
// tenant hold through its privacy-requests/dependencies contract; the callers (sign-service execution, the
// platform preview) add their own Cognito pool lookup (e) and Sign counts (g) and assemble through this rule.
// The former in-process IdentityDependencyInspector (no production caller after S3b) is deleted.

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

/** M-A8 §3.3 — the `User.email` of a retired Personal account. */
export function retiredEmailTombstone(user_id: string): string {
  return `retired+${user_id}@invalid.aramo`;
}

export function isRetiredEmailTombstone(user_id: string, email: string): boolean {
  return email === retiredEmailTombstone(user_id);
}

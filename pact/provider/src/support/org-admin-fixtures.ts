import type { Client } from 'pg';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED §0A M-8 — the ats-web
// organization-administration fixtures, shared by TWO verifiers:
//   - pact/provider/src/verify-api.ts  (aramo-core, apps/ats-service) — keeps the ats-web
//     interactions that stayed on ats-service (e.g. /v1/tenant/assignable-users, /v1/me,
//     /v1/tenant/settings); D-7(b) R-8 — it seeds the same facts on the shared org contract
//     fake (./ats-org-fake.ts) through the OrgAdminSeeder below, not identity rows;
//   - pact/provider/src/verify-org.ts  (aramo-org-service, apps/org-service) — the moved routes.
// Moved here verbatim from verify-api.ts (PC-7b / PC-7c seed helpers) so the two verifiers seed
// byte-identical rows; no copy-paste between them. The two provider states BOTH pacts use are
// built by orgAdminSharedStateHandlers below.

// Equal to verify-api.ts TENANT_ID / PACT_RECRUITER_ACTOR_ID (the ats-web recruiter JWT tenant
// and the audit-event actor the PC-7b audit seed records).
export const PACT_TENANT_ID = '11111111-1111-7111-8111-111111111111';
export const PACT_ORG_AUDIT_ACTOR_ID = '00000000-0000-7000-8000-000000000bb1';

// PC-7b — settings-surface fixture ids + identity seed helpers.
export const ATSW_SITE_ID = '00000000-0000-7000-8000-51e000000001';
export const ATSW_SITE_CHILD_ID = '00000000-0000-7000-8000-51e000000002';
export const ATSW_SITE_INACTIVE_ID = '00000000-0000-7000-8000-51e000000003';

// The tenant row every settings/profile/domain endpoint scopes to. Only
// id+name are required; later Tenant columns are nullable/defaulted.
export async function seedAtsWebTenant(
  c: Client,
  params: {
    domainStatus?: string;
    token?: string | null;
    tokenIssuedAt?: string | null;
    allowedDomain?: string | null;
  } = {},
): Promise<void> {
  await c.query(
    `INSERT INTO identity."Tenant"
       (id, name, domain_verification_status, domain_verification_token,
        domain_token_issued_at, allowed_domain, updated_at)
     VALUES ($1,'Astre Consulting',$2,$3,$4,$5,NOW()) ON CONFLICT (id) DO NOTHING`,
    [
      PACT_TENANT_ID,
      params.domainStatus ?? 'UNVERIFIED',
      params.token ?? null,
      params.tokenIssuedAt ?? null,
      params.allowedDomain ?? null,
    ],
  );
}

export async function seedAtsWebSite(
  c: Client,
  params: { id: string; name: string; isActive?: boolean; parentSiteId?: string | null },
): Promise<void> {
  await c.query(
    `INSERT INTO identity."Site" (id, tenant_id, name, is_active, parent_site_id, updated_at)
     VALUES ($1,$2,$3,$4,$5,NOW()) ON CONFLICT (id) DO NOTHING`,
    [params.id, PACT_TENANT_ID, params.name, params.isActive ?? true, params.parentSiteId ?? null],
  );
}

export async function seedAtsWebIdentityAuditEvent(
  c: Client,
  params: { id: string; eventType: string; subjectId: string; createdAt?: string },
): Promise<void> {
  await c.query(
    `INSERT INTO identity."IdentityAuditEvent"
       (id, tenant_id, actor_type, actor_id, event_type, subject_id, event_payload, created_at)
     VALUES ($1,$2,'user',$3,$4,$5,'{}'::jsonb,$6) ON CONFLICT (id) DO NOTHING`,
    [
      params.id,
      PACT_TENANT_ID,
      PACT_ORG_AUDIT_ACTOR_ID,
      params.eventType,
      params.subjectId,
      params.createdAt ?? '2026-05-01T00:00:00.000Z',
    ],
  );
}


// PC-7c — identity-admin fixture ids + seed helpers. Tables with @updatedAt
// (User/Role/Membership/Team/Invitation) must supply updated_at.
export const ATSW_USER_A = '00000000-0000-7000-8000-05e100000001';
export const ATSW_USER_B = '00000000-0000-7000-8000-05e100000002';
// IC-1 PR-1 — a second tenant that OWNS a user (cross-tenant invite refusal).
export const ATSW_OTHER_TENANT_ID = '22222222-2222-7222-8222-222222222222';
export const ATSW_MEMBERSHIP_ID = '00000000-0000-7000-8000-33b000000001';
export const ATSW_ROLE_ID = '00000000-0000-7000-8000-401e00000001';
export const ATSW_ITEAM_ID = '00000000-0000-7000-8000-77ea00000001';
export const ATSW_TMEMBER_ID = '00000000-0000-7000-8000-77ee00000001';
export const ATSW_EDGE_ID = '00000000-0000-7000-8000-ed6e00000001';

// IC-1 PR-3: every User is born OWNED (NOT NULL tenant_id); the owner defaults to
// the pact tenant and must equal the tenant of the user's (single) membership.
export async function seedAtsWebUser(
  c: Client,
  params: { id: string; email: string; displayName?: string; tenantId?: string },
): Promise<void> {
  await c.query(
    `INSERT INTO identity."User" (id, email, display_name, tenant_id, updated_at)
     VALUES ($1,$2,$3,$4,NOW()) ON CONFLICT (id) DO NOTHING`,
    [params.id, params.email, params.displayName ?? null, params.tenantId ?? PACT_TENANT_ID],
  );
}
export async function seedAtsWebMembership(
  c: Client,
  params: { id: string; userId: string; isActive?: boolean; inviteStatus?: string },
): Promise<void> {
  await c.query(
    `INSERT INTO identity."UserTenantMembership"
       (id, user_id, tenant_id, is_active, invite_status, updated_at)
     VALUES ($1,$2,$3,$4,$5,NOW()) ON CONFLICT (id) DO NOTHING`,
    [params.id, params.userId, PACT_TENANT_ID, params.isActive ?? true, params.inviteStatus ?? 'ACTIVE'],
  );
}
export async function seedAtsWebRole(
  c: Client,
  params: { id: string; key: string },
): Promise<void> {
  await c.query(
    `INSERT INTO identity."Role" (id, key, updated_at)
     VALUES ($1,$2,NOW()) ON CONFLICT (id) DO NOTHING`,
    [params.id, params.key],
  );
}
export async function seedAtsWebMembershipRole(
  c: Client,
  params: { id: string; membershipId: string; roleId: string },
): Promise<void> {
  await c.query(
    `INSERT INTO identity."UserTenantMembershipRole" (id, membership_id, role_id)
     VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING`,
    [params.id, params.membershipId, params.roleId],
  );
}
export async function seedAtsWebIdentityTeam(
  c: Client,
  params: { id: string; name: string; ownerUserId: string },
): Promise<void> {
  await c.query(
    `INSERT INTO identity."Team" (id, tenant_id, name, owner_user_id, updated_at)
     VALUES ($1,$2,$3,$4,NOW()) ON CONFLICT (id) DO NOTHING`,
    [params.id, PACT_TENANT_ID, params.name, params.ownerUserId],
  );
}
export async function seedAtsWebTeamMembership(
  c: Client,
  params: { id: string; teamId: string; userId: string },
): Promise<void> {
  await c.query(
    `INSERT INTO identity."TeamMembership" (id, tenant_id, team_id, user_id)
     VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`,
    [params.id, PACT_TENANT_ID, params.teamId, params.userId],
  );
}
export async function seedAtsWebManagementEdge(
  c: Client,
  params: { id: string; managerUserId: string; reportUserId: string },
): Promise<void> {
  await c.query(
    `INSERT INTO identity."ManagementEdge" (id, tenant_id, manager_user_id, report_user_id)
     VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`,
    [params.id, PACT_TENANT_ID, params.managerUserId, params.reportUserId],
  );
}
export async function seedAtsWebInvitation(
  c: Client,
  params: {
    id: string;
    userId: string;
    membershipId: string;
    tokenHash: string;
    // PC-7d — accept token-reason machine: `expired` stamps expires_at in
    // the past (→ 'expired'); revoked_at/accepted_at drive the other
    // reasons. All default to a valid, unconsumed invite.
    expired?: boolean;
  },
): Promise<void> {
  const expiresExpr = params.expired
    ? `NOW() - INTERVAL '1 day'`
    : `NOW() + INTERVAL '7 days'`;
  await c.query(
    `INSERT INTO identity."Invitation"
       (id, user_id, tenant_id, membership_id, token_hash, expires_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,${expiresExpr},NOW()) ON CONFLICT (id) DO NOTHING`,
    [params.id, params.userId, PACT_TENANT_ID, params.membershipId, params.tokenHash],
  );
}

// The identity rows the organization states touch (moved from verify-api.ts resetAllRows).
// TRUNCATE Tenant CASCADE clears Site (FK) + memberships/teams; IdentityAuditEvent (nullable
// tenant_id, no FK) is standalone. User + Role are global (no tenant FK); CASCADE clears
// memberships, membership-roles, team-memberships, edges, invitations.
export async function resetOrgAdminRows(c: Client): Promise<void> {
  await c.query('TRUNCATE TABLE identity."Tenant" CASCADE');
  // Inc-3 PR-3.7 (Lead scope amendment — the write-freeze retrofit extends to
  // the pact provider harness) — the global TenantWriteFreezeInterceptor reads
  // identity.Tenant.status on EVERY authenticated mutation. Ensure the status
  // column exists (no-op once the pre-lifecycle-status list carries it) so
  // findLifecycleById can read it; a state handler's own tenant seed then
  // defaults to PROVISIONED (which writes normally), and the requestFilter
  // backfills an ACTIVE tenant for interactions that seed none. NOT seeded
  // here — seeding in the reset would pre-empt a state handler's tenant
  // row (its ON CONFLICT DO NOTHING would skip, dropping e.g. allowed_domain).
  await c.query(
    `ALTER TABLE identity."Tenant" ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'PROVISIONED'`,
  );
  await c.query('TRUNCATE TABLE identity."IdentityAuditEvent" CASCADE');
  await c.query('TRUNCATE TABLE identity."User" CASCADE');
  await c.query('TRUNCATE TABLE identity."Role" CASCADE');
}

// Inc-3 PR-3.7 — the requestFilter write-freeze backfill both verifiers run before every
// replayed request: an ACTIVE tenant ONLY when the interaction seeded none (ON CONFLICT DO
// NOTHING never clobbers a state-seeded tenant). Best-effort; a read that never touches
// identity.Tenant is unaffected either way.
export async function backfillActiveTenant(c: Client): Promise<void> {
  await c.query(
    `ALTER TABLE identity."Tenant" ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'PROVISIONED'`,
  );
  await c.query(
    `INSERT INTO identity."Tenant" (id, name, status, is_active, updated_at)
       VALUES ($1, 'pact-write-freeze', 'ACTIVE', true, now())
     ON CONFLICT (id) DO NOTHING`,
    [PACT_TENANT_ID],
  );
}

// D-7(b) (LOCKED) R-8 — the organization facts the two shared states seed, written through a seeder:
// verify-org.ts (org-service owns the identity rows) seeds the rows over SQL (sqlOrgAdminSeeder);
// verify-api.ts (ats-service reads organization facts only through org-service's contracts) seeds the
// same facts on the shared org contract fake (./ats-org-fake.ts). Same ids, same values.
export interface OrgAdminSeeder {
  tenant(): Promise<void>;
  user(params: { id: string; email: string; displayName?: string; tenantId?: string }): Promise<void>;
  membership(params: { id: string; userId: string; isActive?: boolean; inviteStatus?: string }): Promise<void>;
  role(params: { id: string; key: string }): Promise<void>;
  membershipRole(params: { id: string; membershipId: string; roleId: string }): Promise<void>;
}

/** The SQL seeder over the identity rows (the organization's owner database). */
export function sqlOrgAdminSeeder(c: Client): OrgAdminSeeder {
  return {
    tenant: () => seedAtsWebTenant(c),
    user: (p) => seedAtsWebUser(c, p),
    membership: (p) => seedAtsWebMembership(c, p),
    role: (p) => seedAtsWebRole(c, p),
    membershipRole: (p) => seedAtsWebMembershipRole(c, p),
  };
}

// The two provider states used by interactions in BOTH pacts:
//   'an ats-web admin and a tenant exist'                  — aramo-core: tenant-settings write,
//     …; aramo-org-service: domain-verification, profile, roles-catalog.
//   'an ats-web admin and a tenant user with a role exist' — aramo-core: assignable-users read;
//     aramo-org-service: tenant-users reads + lifecycle.
// Each verifier passes its own client + full reset (verify-api's resetAllRows also clears
// every ATS schema; verify-org's clears the organization rows).
export function orgAdminSharedStateHandlers(deps: {
  withClient: <T>(fn: (c: Client) => Promise<T>) => Promise<T>;
  resetAllRows: (c: Client) => Promise<void>;
  /** Where the organization facts go (default: the identity rows over SQL). */
  seeder?: (c: Client) => OrgAdminSeeder;
}): Record<string, () => Promise<void>> {
  const { withClient, resetAllRows } = deps;
  const seederOf = deps.seeder ?? sqlOrgAdminSeeder;
  return {
    'an ats-web admin and a tenant exist': async () => {
      await withClient(async (c) => {
        await resetAllRows(c);
        await seederOf(c).tenant();
      });
    },
    'an ats-web admin and a tenant user with a role exist': async () => {
      await withClient(async (c) => {
        await resetAllRows(c);
        const seed = seederOf(c);
        await seed.tenant();
        await seed.user({ id: ATSW_USER_A, email: 'ada@astre.example', displayName: 'Ada Lovelace' });
        await seed.membership({ id: ATSW_MEMBERSHIP_ID, userId: ATSW_USER_A });
        await seed.role({ id: ATSW_ROLE_ID, key: 'recruiter' });
        await seed.membershipRole({
          id: '00000000-0000-7000-8000-401e0000000a',
          membershipId: ATSW_MEMBERSHIP_ID,
          roleId: ATSW_ROLE_ID,
        });
      });
    },
  };
}

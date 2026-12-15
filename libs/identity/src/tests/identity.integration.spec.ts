import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { v7 as uuidv7 } from 'uuid';
import {
  ARAMO_POSTGRES_TEST_IMAGE, resolveIdentityMigrations } from '@aramo/common';
import { PLATFORM_ROLE_KEYS } from '@aramo/identity-contracts';

import {
  IdentityAuditRepository,
  TENANT_SCOPED_EVENT_TYPES,
  type EventType,
} from '../lib/audit/identity-audit.repository.js';
import { IdentityRepository } from '../lib/identity.repository.js';
import { IdentityService } from '../lib/identity.service.js';
import { PrismaService } from '../lib/prisma/prisma.service.js';
import { RoleRepository } from '../lib/role.repository.js';
import { RoleService } from '../lib/role.service.js';
import { TenantRepository } from '../lib/tenant.repository.js';
import { TenantService } from '../lib/tenant.service.js';
import {
  encodeCursor,
  decodeCursor,
} from '../lib/util/identity-audit-cursor.js';
import {
  runIdentitySeed,
  SEED_IDS,
  SEED_COGNITO_SUB,
  SEED_ADMIN_EMAIL,
  SEED_TENANT_NAME,
  SEED_SERVICE_ACCOUNT_NAME,
  ROLES1_ADMIN_SIGN_SCOPES,
  ROLES1_OWNER_SIGN_SCOPES,
} from '../../prisma/seed.js';

// PR-1.5 Workstream C — the identity migration set now comes from the single
// shared ordered helper (@aramo/common). Previously this site hand-listed 10 of
// the 11 identity migrations (it omitted add_site_hierarchy); consuming the full
// ordered set is behavior-neutral (the extra table is additive) and removes the
// curated-list bitrot the inline comments used to fight (allowed_domain /
// identity_provider / tenant-profile column drift). Next identity migration =
// one-line edit in the helper.
const MIGRATION_PATHS = resolveIdentityMigrations(
  resolve(__dirname, '../../../..'),
);

const TENANT_KEYSET = '20000000-2222-7222-8222-200000000001';

// ROLES-1 PR-2 — the Sign admin scopes the organization tenant_admin carries on top of the
// pre-ROLES-1 ATS + organization set.
function withRoles1AdminSign(list: readonly string[]): string[] {
  return [...new Set([...list, ...ROLES1_ADMIN_SIGN_SCOPES])].sort();
}

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')(
  'Identity module — integration (real Postgres 17)',
  () => {
    let container: StartedPostgreSqlContainer;
    let prisma: PrismaService;
    let identitySvc: IdentityService;
    let tenantSvc: TenantService;
    let roleSvc: RoleService;
    let auditRepo: IdentityAuditRepository;

    beforeAll(async () => {
      container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
      const url = container.getConnectionUri();
      const setupClient = new PrismaService(url);
      await setupClient.$connect();
      for (const migrationPath of MIGRATION_PATHS) {
        const migrationSql = readFileSync(migrationPath, 'utf8');
        const statements = splitDdl(migrationSql);
        for (const stmt of statements) {
          const trimmed = stmt.trim();
          if (trimmed.length === 0) continue;
          await setupClient.$executeRawUnsafe(trimmed);
        }
      }
      await setupClient.$disconnect();

      prisma = new PrismaService(url);
      await prisma.$connect();

      // D-AUTHZ-PLATFORM-INVITE-1 — IdentityService now also takes
      // IdentityAuditService + RoleBundleValidator. The read paths exercised
      // in this spec never reach either dependency, so stub them with
      // undefined-casts (mirrors the resolveUser unit spec pattern).
      identitySvc = new IdentityService(
        new IdentityRepository(prisma),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        undefined as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        undefined as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        undefined as any,
      );
      tenantSvc = new TenantService(new TenantRepository(prisma));
      roleSvc = new RoleService(new RoleRepository(prisma));
      auditRepo = new IdentityAuditRepository(prisma);
    }, 120_000);

    afterAll(async () => {
      await prisma?.$disconnect();
      await container?.stop();
    });

    // -----------------------------------------------------------------
    // Tests 10 + 11 — seed determinism
    // -----------------------------------------------------------------

    it('test 10 — seed first run creates all 10 entity categories', async () => {
      await runIdentitySeed(prisma);

      const tenant = await prisma.tenant.findUnique({ where: { id: SEED_IDS.tenant } });
      expect(tenant?.name).toBe(SEED_TENANT_NAME);

      const user = await prisma.user.findUnique({ where: { id: SEED_IDS.user_admin } });
      expect(user?.email).toBe(SEED_ADMIN_EMAIL);

      const membership = await prisma.userTenantMembership.findUnique({
        where: { id: SEED_IDS.membership_admin },
      });
      expect(membership?.user_id).toBe(SEED_IDS.user_admin);
      expect(membership?.tenant_id).toBe(SEED_IDS.tenant);

      const extId = await prisma.externalIdentity.findUnique({
        where: { id: SEED_IDS.external_identity_admin },
      });
      expect(extId?.provider).toBe('cognito');
      expect(extId?.provider_subject).toBe(SEED_COGNITO_SUB);
      expect(extId?.user_id).toBe(SEED_IDS.user_admin);

      const roles = await prisma.role.findMany({ orderBy: { key: 'asc' } });
      // AUTHZ-1 (2026-06-04): tenant role catalog expanded 4 -> 13.
      // AUTHZ-1b (2026-06-04): revised to the 12 staffing-tenant roles
      // (retire 5 / add 4 / rename finance_hr -> finance / preserve
      // candidate). AUTHZ-2 (2026-06-04): adds the platform-tier
      // super_admin role (catalog row 13; namespace-separate from the
      // 12 tenant roles).
      // Settings S4 (2026-06-05): adds tenant-tier auditor_with_financials
      // (catalog 14 total = 13 tenant + 1 platform; the grant is gated by
      // the audit.financials_enabled KNOWN_SETTING at the role-assign
      // path, NOT at seed/catalog level).
      // ROLES-1 PR-2 — row 0010 = ats_admin, row 02b0 = tenant_admin; org_admin is gone.
      expect(roles.map((r) => r.key)).toEqual([
        'account_manager',
        'ats_admin',
        'auditor',
        'auditor_with_financials',
        'back_office',
        'candidate',
        'catalog_manager', // CCP A1
        'commercial_ops', // CCP A1
        'delivery_manager',
        'finance',
        'finance_admin', // CCP A1
        'lead_recruiter',
        'platform_owner', // CCP A1
        'read_only_auditor', // CCP A1
        'recruiter',
        'recruiting_manager',
        // PX-V1 PX-3 — Sign product roles (seeded Role rows; excluded from the
        // ATS tenant RolePicker but present in the full role table).
        'sign_admin',
        'sign_owner', // ROLES-1 PR-3: the retired row stays (inactive, history only)
        'sign_sender',
        'sign_viewer',
        'sourcer',
        'super_admin',
        'support_admin', // CCP A1
        'tenant_admin',
        'tenant_owner',
      ]); // CCP A1 +6 roles / +15 scopes / +45 grants → 25 / 205 / 984: the role table 19 → 25 rows.

      const scopes = await prisma.scope.findMany({ orderBy: { key: 'asc' } });
      // HK-IDENT-SCOPES: +6 scopes (41 -> 47). AUTHZ-2: +3 platform:*
      // scopes (a SEPARATE namespace). AUTHZ-D4a: +4 team-model scopes
      // (company:assign, org:manage, team:manage, company:read:all) —
      // tenant scopes 47 -> 51; the platform slice is unchanged at 3.
      // Reporting-Scope-Seed: +2 reporting:* scopes (dashboard:read +
      // report:read; PR-A7 gap-and-note closure).
      //
      // NOTE: this sorted-list assertion has carried pre-existing
      // staleness from prior PRs (AUTHZ-D5 + D-AUTHZ-COMP-WRITE-1 added
      // 8 compensation:* scopes but did NOT extend this list — the spec
      // is skip-gated by ARAMO_RUN_INTEGRATION=1 so the staleness has
      // not been caught at CI). The Reporting-Scope-Seed follows the
      // D-AUTHZ-COMP-WRITE-1 precedent (surgical update — count
      // assertions updated, sorted list left as the historical
      // staleness pattern, since correcting it now would mix
      // pre-existing comp-scope staleness into a focused reporting
      // seed). Filed as carry HK-INTEGRATION-SPEC-COMP-STALE.
      //
      // Settings-D1 follows the same precedent: the COUNT assertions in
      // this file (roleScope.count → 443, the non-platform scope catalog
      // → 77) are updated to the authoritative testcontainer values; the
      // sorted-list catalog/role-set arrays in this test (and tests 14,
      // 17, AUTHZ-1) remain the HK-INTEGRATION-SPEC-COMP-STALE carry. The
      // real catalog now ALSO contains 'export:read' + 'import:read'
      // (and ~19 other scopes from Task/Commercial/Financials/Req-Gating/
      // Selection/Search). Full reconciliation of the ~13 stale arrays is
      // deferred to a dedicated HK-INTEGRATION-SPEC-COMP-STALE PR — folding
      // it into this focused authz scope-seed would balloon the manually-
      // reviewed authz surface.
      expect(scopes.map((s) => s.key)).toEqual([
        'activity:create',
        'activity:read',
        'activity:redact',
        'address:lookup',
        'assignment:commercials:approve',
        'assignment:commercials:read',
        'assignment:commercials:write',        'assignment:end',
        'assignment:extend',
        'assignment:read',        'attachment:create',
        'attachment:delete',
        'attachment:read',
        'audit:read',
        'auth:session:read',
        'calendar:event-create',
        'calendar:event-delete',
        'calendar:event-edit',
        'client-selection:create',
        'client-selection:interview:schedule',
        'client-selection:interview:transition',
        'client-selection:read',
        'client-selection:transition',
        'client-submittal-policy:override',
        'client-submittal-policy:read',
        'client-submittal-policy:write',
        'communication:disposition:write',
        'communication:email:send',
        'communication:meeting:cancel',
        'communication:meeting:create',
        'communication:meeting:edit',
        'communication:meeting:read',
        'communication:notes:write',
        'communication:read',
        'communication:template:manage',
        'communication:template:read',
        'communication:voice:call',
        'company:assign',
        'company:create',
        'company:delete',
        'company:edit',
        'company:read',
        'company:read:all',
        'company:read_commercial',
        'company:search',
        'compensation:edit:bill',
        'compensation:edit:pay',
        'compensation:view:bill',
        'compensation:view:margin:percent',
        'compensation:view:pay',
        'compensation:view:revenue',
        'compensation:view:spread:amount',
        'compensation:view:spread:percent',
        'consent:decision-log:read',
        'consent:read',
        'consent:write',
        'contact:create',
        'contact:delete',
        'contact:edit',
        'contact:read',
        'contact:search',
        'dashboard:read',
        'document:create',
        'document:execute',
        'document:manage',
        'document:read',
        'document_requirement:manage',
        'document_requirement:read',
        'document_template:author', // ORG-UX-1 §4.1
        'document_template:manage',
        'document_template:read',
        'engagement:policy:override',
        'engagement:policy:read',
        'engagement:policy:write',
        'examination:create',
        'examination:read',
        'export:read',
        'identity:resolve',
        'identity:tenant:read',
        'identity:user:read',
        'import:read',
        'integration:pipeline-mapping:write',
        'integration:read',
        'integration:write',
        'offer:create',
        'offer:read',
        'offer:read:financial',
        'offer:transition',
        'org:manage',
        'pipeline:add',
        'pipeline:change-status',
        // L2-C — CATALOG-ONLY, granted to NO role (system-only COMPLETE capability).
        'pipeline:complete',
        'pipeline:read',
        'pipeline:re-add', // Remediation v1.0 R3 (DEF-15(b)); DB collation orders it after pipeline:read
        'pipeline:resume:set',
        'placement:activate',
        'placement:create',
        'placement:permanent:read',
        'placement:permanent:terms:write',
        'placement:permanent:transition',
        'placement:read',
        'placement:remedy:resolve',
        'placement:replace',
        'placement:terminate',
        'placement:transition',
        'platform:admin:invite',
        'platform:approval:read', // CCP A1
        'platform:billing:amount:read', // CCP-A1 Amendment A1 (Finance amount scope)
        'platform:billing:approve', // CCP A1
        'platform:billing:read', // CCP A1
        'platform:billing:request', // CCP A1
        'platform:catalog:approve', // CCP A1
        'platform:catalog:draft', // CCP A1
        'platform:catalog:publish', // CCP A1
        'platform:catalog:read', // CCP A1
        'platform:commercial:audit:read', // CCP A1
        // DOC-TEMPLATE-LIB-1 T-2 — platform-tier document-template scopes.
        'platform:document_template:manage',
        'platform:document_template:read',
        'platform:entitlement:approve', // CCP A1
        'platform:entitlement:request', // CCP A1
        // ATI-SEP-1 A2 A-c (P1) — platform-owned matching calibration scopes.
        'platform:matching_policy:read',
        'platform:matching_policy:write',
        'platform:payment:request', // CCP-A1 Amendment A2 (Payment request scope)
        'platform:skill:manage',
        'platform:skill:read',
        'platform:subscription:approve', // CCP A1
        'platform:subscription:read', // CCP A1
        'platform:subscription:request', // CCP A1
        'platform:subscription:support', // CCP A1
        'platform:tenant:lifecycle:manage',
        'platform:tenant:provision',
        'platform:tenant:read',
        'portal:consent:read',
        'portal:consent:write',
        'portal:dispute:read',
        'portal:dispute:write',
        'portal:profile:edit',
        'portal:profile:read',
        'portal:verification:read',
        'pre_start_requirement:act',
        'pre_start_requirement:configure',
        'pre_start_requirement:publish',
        'pre_start_requirement:read',
        'pre_start_requirement:read_restricted_evidence',
        'pre_start_requirement:reopen',
        'pre_start_requirement:verify',
        'pre_start_requirement:waive_advisory',
        'pre_start_requirement:waive_blocking',
        'report:read',
        'requisition:approve',
        'requisition:assign',
        'requisition:create',
        'requisition:create:establish',
        'requisition:delete',
        'requisition:edit',
        'requisition:edit:financials',
        'requisition:edit:status',
        'requisition:import:read',
        'requisition:import:write',
        'requisition:profile:edit',
        'requisition:profile:generate',
        'requisition:read',
        'requisition:read:all',
        'requisition:search',
        'requisition:view:financials',
        'saved-list:create',
        'saved-list:delete',
        'saved-list:edit',
        'saved-list:read',
        // TIP-E2E INC-3 (ARAMO-TIP-E2E-INC-3-v1.0-LOCKED §8) — screening scopes.
        'screening:confirm',
        'screening:create',
        'screening:edit',
        'screening:read',
        'screening:transcript:read',
        'selection:outreach',
        'selection:read',
        'selection:write',
        // PX-V1 PX-3 — Sign product scopes (sorted between selection and submittal).
        // Sign S-1 — the Sign permission contract adds 10 sign:* scopes.
        'sign:billing:manage',
        'sign:contact:read',
        'sign:envelope:create',
        'sign:envelope:manage:all',
        'sign:envelope:read',
        'sign:envelope:read:all',
        'sign:envelope:send',
        'sign:integration:manage',
        'sign:member:manage',
        'sign:report:read',
        'sign:settings:manage',
        'submittal:approve',
        'submittal:create',
        'talent:create',
        'talent:delete',
        'talent:edit',
        'talent:edit:contact',
        'talent:read',
        'talent:search',
        'talent:source',
        'task:read',
        'task:write',
        'team:manage',
        'tenant:admin:domain',
        'tenant:admin:integrations', // Phase 3 (LOCKED) R-1 (granted to tenant_owner + tenant_admin).
        'tenant:admin:profile',
        'tenant:admin:settings',
        'tenant:admin:sites',
        'tenant:admin:user-manage',
        'tenant:user:read:assignable',
        'tenant:user:read:directory',
      ]);

      const roleScopes = await prisma.roleScope.count();
      // ROLE_SCOPE_ASSIGNMENTS rows (4 roles, 85 total):
      //   tenant_admin 47 + recruiter 31 + candidate 4 + super_admin 3 = 85.
      // AUTHZ1_BUNDLES rows (10 roles, 200 total):
      //   tenant_owner 47 + account_manager 35 + sourcer 14 + finance 6 +
      //   auditor 5 + auditor_with_financials 5 + recruiting_manager 33 +
      //   delivery_manager 12 + lead_recruiter 31 + back_office 12 = 200.
      // D5_COMPENSATION_BUNDLES rows (10 roles):
      //   pre-D-AUTHZ-COMP-WRITE-1 view-only: TA 6 + TO 6 + AM 4 + recruiter 1 +
      //     RM 1 + LR 1 + back 1 + DM 4 + finance 2 + auditor_with_financials 6 = 32.
      //   D-AUTHZ-COMP-WRITE-1 +9 edit scopes: TA +2 + TO +2 + AM +1 + recruiter +1 +
      //     RM +1 + LR +1 + back +1 (DM/finance/auditor_with_financials read-only) = +9.
      //   Total D5: 32 + 9 = 41.
      // REPORTING_SEED_BUNDLES rows (8 roles, 16 total):
      //   TA 2 + TO 2 + AM 2 + RM 2 + recruiter 2 + LR 2 + BO 2 + DM 2 = 16.
      //   Sourcer / finance / auditor / auditor_with_financials NOT in this
      //   bundle — auditor-tier report:read + audit-log:read deferred to
      //   the Reporting/Audit DDR (Amendment v1.1 Ruling B-iii).
      // SELECTION_SEED_BUNDLES rows (8 roles, 20 total) — R7 BE-prereq:
      //   write-tier 6 × 3 (read+write+outreach) = 18; read-only 2 × 1 = 2.
      //   TA 3 + TO 3 + AM 3 + RM 3 + recruiter 3 + LR 3 + DM 1 + BO 1 = 20.
      //   Sourcer / finance / auditor / auditor_with_financials / candidate
      //   / super_admin NOT in this bundle (Amendment v1.1 §2 Ruling 2).
      // GRAND TOTAL: 85 + 200 + 41 + 16 + 20 = 362.
      //
      // History of corrections in this assertion:
      //   - Previously 291 (stale; under-counted by 26 D5 view rows from
      //     the pre-D-AUTHZ-COMP-WRITE-1 state).
      //   - D-AUTHZ-COMP-WRITE-1 corrected the baseline AND added +9
      //     edit-scope assignments — 291 → 326.
      //   - Reporting-Scope-Seed adds +16 reporting-scope assignments
      //     (the 8 operational roles × dashboard:read + report:read) —
      //     326 → 342.
      //   - R7 BE-prereq adds +20 selection-scope assignments (6 write-
      //     tier × 3 + 2 read-only × 1; Amendment v1.1 §2 Ruling 2) —
      //     342 → 362.
      //   - Search PR-1 adds +28 search-scope assignments (per-entity
      //     :read-holder parity; SEARCH_SEED_BUNDLES @ 0x800+): company:search
      //     × 9 + requisition:search × 10 + contact:search × 9 = 28
      //     (talent:search REUSED — already counted in the 85+200 above) —
      //     362 → 390.
      // Search-Scope-Seed breakdown — 28 rows:
      //   company:search  — TA/TO/AM/RM/recruiter/LR/BO/DM/sourcer        (9)
      //   requisition:search — the 9 above + finance                      (10)
      //   contact:search  — same 9 as company:search                      (9)
      //
      // POST-SEARCH DRIFT (the 390 above was the last count this assertion
      // tracked; subsequent seed PRs grew RoleScope but — because the sorted
      // scope-CATALOG list assertion higher up (~L177) went stale at the same
      // time and aborts test 10 before this line — the count was never re-
      // validated and stayed 390). Authoritative count from the seeded
      // testcontainer (this PR's measurement): 433 pre-Settings-D1, +10 from
      // the Settings-D1 import/export grants (import:read × 8 operational +
      // export:read × 2 admin; IMPORT_EXPORT_SEED_BUNDLES @ 0x900) = 443.
      //   390 → 433 = +43 pre-existing drift (TASK +18, COMMERCIAL +3,
      //   FINANCIALS +6, REQ_GATING +16, etc. — the HK-INTEGRATION-SPEC-
      //   COMP-STALE carry; the sorted-list assertions remain that carry).
      //   433 → 443 = +10 Settings-D1.
      //   443 → 445 = +2 Settings-D2 (audit:read × tenant_admin + tenant_owner;
      //   AUDIT_READ_SEED_BUNDLES @ 0x910).
      //   445 → 447 = +2 Settings-D3 (tenant:admin:profile × tenant_admin +
      //   tenant_owner; PROFILE_ADMIN_SEED_BUNDLES @ 0x920). Verified against
      //   the testcontainer: ONLY those two roles gained the dedicated scope.
      //   447 → 449 = +2 Settings-D4 (tenant:admin:sites × tenant_admin +
      //   tenant_owner; SITES_ADMIN_SEED_BUNDLES @ 0x930). Verified against the
      //   testcontainer: ONLY those two roles gained the dedicated scope.
      //   449 → 458 = +9 §5 Auth-Hardening D4 (tenant:user:read:assignable ×
      //   the 9 work-assigning operational roles; ASSIGNABLE_USERS_SEED_BUNDLES
      //   @ 0x940). The recruiter-tier minimal assignable-roster read.
      //   458 → 468 = +10 §5 Auth-Hardening D4b (tenant:user:read:directory ×
      //   the 10 list-view viewers = the 9 + finance; DIRECTORY_SEED_BUNDLES
      //   @ 0x950). The name-resolver (id→name incl. inactive).
      //   468 → 470 = +2 Domain-Enforcement P2b (tenant:admin:domain ×
      //   tenant_owner + tenant_admin; DOMAIN_ADMIN_SEED_BUNDLES @ 0x960).
      //   470 → 472 = +2 TR-2a-3 (identity:resolve × tenant_owner +
      //   tenant_admin; IDENTITY_RESOLVE_SEED_BUNDLES @ 0x970).
      // PR-B HK-INTEGRATION-SPEC-COMP-STALE reconciliation: the role-bundle
      // snapshots in tests 10/14/17 were caught up to the merged-seed truth
      // (libs/identity was never in the CI integration lane, so they drifted).
      // The total roleScope rows follow: 505 pre-placement-matrix (all deltas
      // governed, in-catalog scopes from merged tracks — pre-start/portal-
      // dispute/activity:redact — with no privilege leaks and no removals; the
      // five placement scopes were in-catalog but ZERO-GRANT at this point).
      //   505 → 523 = +18 Track3/E1-b Placement role matrix (PLACEMENT_SEED_
      //   BUNDLES @ 0xa00): recruiter × 3 (read/create/transition) + account_
      //   manager × 5 + tenant_admin × 5 + tenant_owner × 5. super_admin and
      //   every other role gain nothing (fail-closed, no inheritance).
      //   523 → 526 = +3 Track3/E4 placement:replace (account_manager,
      //   tenant_admin, tenant_owner; recruiter and all others gain nothing —
      //   Owner=Admin mirror, no inheritance).
      // Track8/T8-P2: +7 requisition:import grants (read×4 + write×3) -> 546.
      // Track4/T4-D: +13 assignment role grants (read×4 + create/update/end×3) → 526 -> 539.
      // Track5/T5-P1: +6 assignment:commercials grants -> 545. Track8/T8-P2: +7
      // requisition:import grants (read x4 + write x3) -> 552.
      // Track7/T7-P1: +7 placement:permanent grants (read×4 + transition×3) -> 559.
      // Track7/T7-P2: +3 placement:remedy:resolve grants (account_manager/tenant_admin/tenant_owner) -> 562.
      // Track7/T7-P3: +3 placement:permanent:terms:write grants (account_manager/tenant_admin/tenant_owner) -> 565.
      // Track8/T8-CONNECTOR-A: +4 integration:read/write grants (tenant_admin/tenant_owner ×2) -> 569.
      // L8-B1: +3 submittal-policy:write grants -> 572; +3 requisition:approve grants (account_manager/tenant_admin/tenant_owner) -> 575.
      expect(roleScopes).toBe(991); // Phase 3 R-1 +1 scope / +2 grants → 25 / 208 / 991 (tenant:admin:integrations × tenant_owner/tenant_admin, md5 org-ms-1 ids) → 989+2=991. // CCP-A1-A2 +1 scope / +2 grants → 25 / 207 / 989 (platform:payment:request × 2 holders) → 987+2=989. // CCP-A1-A1 +1 scope / +3 grants → 25 / 206 / 987 (platform:billing:amount:read × 3 holders) → 984+3=987. // CCP A1 +6 roles / +15 scopes / +45 grants → 25 / 205 / 984 (39 commercial + 6 × platform:tenant:read) → 939+45=984. // ATI-SEP-1 A2 A-c (P1) +2 grants (super_admin × platform:matching_policy:{read,write}, 0x314/0x315) → 939. // ATS-QA-1 A4 +3 pipeline:resume:set → 937. // ORG-UX-1 +5 document_template:author −2 tenant:admin:user-manage → 934. // Remediation v1.0 R3 +5 pipeline:re-add grants (lead_recruiter/recruiting_manager/ats_admin/tenant_owner, range 0x1740+, + tenant_admin derived via ROLES1_ATS_GRANT_SOURCES) → 926+5=931. // DOC-TEMPLATE-LIB-1 T-5: −3 (sign_admin × sign:template:{use,manage} + sign_sender × sign:template:use removed) → 929−3=926. // ROLES-1 PR-3: −13 (the retired sign_owner: 3 sender + 10 contract grants no longer seeded; its row stays, inactive) → 942−13=929. // DOC-TEMPLATE-LIB-1 T-4 (§6.3): −1 (ats_admin × document_template:manage retired) +2 (sign_admin, sign_sender × document_template:read) → 941−1+2=942. // ROLES-1 PR-2 (§3.2): −6 ats_admin org-wide scopes (D-2) +11 tenant_owner Sign owner set (billing incl., sign:template:* excluded) +148 tenant_admin (140 ats_admin + 10 Sign admin − 2 baseline already in its org set) → 788−6+11+148=941. // DOC-TEMPLATE-LIB-1 T-2 +2 grants (super_admin × platform:document_template:{read,manage}, 0x312/0x313) → 786+2=788. // Sign S-1 +23 Sign role-contract grants (0x1720+) → 763+23=786. // TIP-E2E INC-3 A1 +3 grants (screening:transcript:read × recruiter/lead_recruiter/recruiting_manager, range 0x1710+) → 760+3=763. // TIP-E2E INC-3 +12 grants (screening:{read,create,edit,confirm} × recruiter/lead_recruiter/recruiting_manager, RoleScope range 0x1700..0x170b) → 748+12=760. // IC-3 PR-7 +8 grants (org_admin × ORG_ADMIN_SCOPE_KEYS, range 0x1600+) → 740+8=748. // TIP-E2E INC-1a +6 grants (examination:create × tenant_owner/tenant_admin/account_manager/recruiting_manager/recruiter/lead_recruiter; super_admin is platform-tier and excluded) → 734+6=740. // M365-SCHED-1 A1 +12 communication:meeting:{read,edit,cancel} grants (× recruiter/AM/tenant_admin/tenant_owner) → 722+12=734. // CRM-1 (SavedList activation) +29 grants (saved-list:{read,create,edit} × 9 operational roles [27] + saved-list:delete × tenant_admin/tenant_owner [2], range 0x1370+) → 693+29=722. // R-SYNC union: D-EMAIL-TPL-1 (ET-4) +6 grants (communication:template:read×4 + :manage×2, EMAIL_TEMPLATE_SEED_BUNDLES relocated 0x1360+) + PX-V1 PX-3 +10 grants (sign:envelope:{create,send,read}×owner/admin/sender [9] + :read×viewer [1], ESIGN_SENDER_SEED_BUNDLES 0x1350+) → 677+10+6=693. // CSP PR-2: +6 grants (client-submittal-policy:{read,write} × tenant_admin/tenant_owner [4] + :override × tenant_admin/tenant_owner [2], ranges 0x1330+/0x1340+) → 671+6=677. DOC-3: +4 grants (document:execute × recruiter/AM/tenant_admin/tenant_owner, DOCUMENTS_DOC3_SEED_BUNDLES 0x1320+) → 667+4=671. // DOC-2: +12 grants (document_template:read×4 + document_template:manage×2 + document_requirement:read×4 + document_requirement:manage×2, dedicated DOCUMENTS_DOC2_SEED_BUNDLES @ 0x1310+); document_type:manage→document:manage rename grant-neutral → 655+12=667. // DOC-1a: +10 grants (document:read×4 + document:create×4 + document_type:manage→document:manage×2, dedicated DOCUMENTS_SEED_BUNDLES @ 0x1300+) → 645+10=655. // TI-1D-D: +4 grants (pipeline:resume:set × tenant_admin/tenant_owner/recruiter/account_manager; dedicated RESUME_SELECT_SEED_BUNDLES @ 0x1200+) → 641+4=645. SKILL-TAX-1F-A: +2 grants (super_admin × platform:skill:{read,manage}) → 639+2=641. talent:edit:contact: +2 grants (× tenant_admin/tenant_owner, range 0x1110+) → 637+2=639. WL-B2: +6 grants (address:lookup × tenant_admin/recruiter [ROLE_SCOPE_ASSIGNMENTS] + tenant_owner/account_manager/recruiting_manager/lead_recruiter [ADDRESS_LOOKUP_SEED_BUNDLES, range 0x1100+]) → 631+6=637. COMM PART A: +2 grants (engagement:policy:override × tenant_admin/tenant_owner, range 0xf40+) → 629+2=631. COMM-C2B: +8 grants (communication:email:send + communication:meeting:create × recruiter/AM/tenant_admin/tenant_owner, range 0xf30+) → 621+8=629. COMM-C3: +4 grants (engagement:policy:read + engagement:policy:write × tenant_admin/tenant_owner) → 617+4=621. L6-0: −6 grants (assignment:create + assignment:update × account_manager/tenant_admin/tenant_owner removed as grounded-dead ACTIVE_RESERVED) → 623−6=617. L4/P5: +8 grants (offer:read + offer:read:financial × recruiter/AM/tenant_admin/tenant_owner) → 615+8=623. L2-I (D1): +2 grants (integration:pipeline-mapping:write × tenant_admin/tenant_owner, range 0xf10+) → 613+2=615. L2-F: +12 client-selection grants (create/read/transition × recruiter/AM/tenant_admin/tenant_owner) → 593+12. HYG-1: 605 − 12 removed grants (pipeline:remove ×2, pipeline:add-activity ×7, submittal-policy:write ×3) → 593

      const utmRole = await prisma.userTenantMembershipRole.findUnique({
        where: { id: SEED_IDS.membership_role_admin },
      });
      expect(utmRole?.membership_id).toBe(SEED_IDS.membership_admin);
      // ROLES-1 PR-2 (§6) — the dev admin's original assignment row is row 0010 = ats_admin;
      // the organization tenant_admin is the second assignment.
      expect(utmRole?.role_id).toBe(SEED_IDS.roles.ats_admin);
      const utmOrg = await prisma.userTenantMembershipRole.findUnique({ where: { id: SEED_IDS.membership_role_admin_org } });
      expect(utmOrg?.role_id).toBe(SEED_IDS.roles.tenant_admin);

      const sa = await prisma.serviceAccount.findUnique({
        where: { id: SEED_IDS.service_account_system },
      });
      expect(sa?.name).toBe(SEED_SERVICE_ACCOUNT_NAME);

      const auditRows = await prisma.identityAuditEvent.findMany();
      // D-AUTHZ-COMP-WRITE-1 audit count. Re-derived breakdown:
      //   - pre-A1a baseline (1 tenant + 1 user + 1 membership +
      //     1 external_identity + 2 roles + 6 scopes + 1 SA)          = 13
      //   - PR-A1a (1 role.candidate + 8 portal/ATS-subset scopes)   = +9
      //   - PR-A1a-2 + HK-IDENT-SCOPES (33 scope.created entries:
      //     27 + 6)                                                    = +33
      //   - AUTHZ-1 / AUTHZ-1b (9 role.created events for the 9
      //     staffing-tenant roles)                                     = +9
      //   - AUTHZ-2 (1 platform tenant.created + 1 super_admin
      //     role.created + 3 platform scope.created)                  = +5
      //   - AUTHZ-D4a (4 scope.created events for the team-model
      //     scopes; the +9 runtime EVENT_TYPES are emitted by the
      //     mechanisms at use-time, NOT at seed-time)                  = +4
      //   - AUTHZ-D5 (6 scope.created events for the
      //     compensation:view:* scopes)                                = +6
      //   - Settings S4 (1 role.created event for the
      //     auditor_with_financials seed role; the role grants no new
      //     scopes, so no scope.created events)                       = +1
      //   - D-AUTHZ-COMP-WRITE-1 (2 scope.created events for the
      //     compensation:edit:* WRITE-side scopes)                    = +2
      //                                                       total   = 82
      //
      // HK-INTEGRATION-SPEC-COMP-STALE reconciliation (authoritative
      // testcontainer count = 82): the audit trail has emitted 82 events
      // since D-AUTHZ-COMP-WRITE-1. The prior "84" was incorrect — it
      // assumed Reporting-Scope-Seed emitted 2 scope.created events, but
      // that seed (and EVERY scope-seed since — Selection, Search, Task,
      // Commercial, Financials, Req-Gating, Settings-D1 import/export)
      // deliberately emits NO scope.created audit events. So the 18+ scopes
      // added after D-AUTHZ-COMP-WRITE-1 contribute zero audit rows; the
      // count correctly stays 82. (This assertion was never reached before
      // — the stale scope-catalog list above aborted test 10 first.)
      expect(auditRows.length).toBe(82); // HYG-1: 84 − 2 scope.created audit events (pipeline:remove, pipeline:add-activity; submittal-policy:write never emitted one)
      // Every audit event uses actor_type 'system' and actor_id = SA id.
      for (const row of auditRows) {
        expect(row.actor_type).toBe('system');
        expect(row.actor_id).toBe(SEED_IDS.service_account_system);
      }
    });

    it('test 11 — second seed run is idempotent (no errors, no duplicates, state identical)', async () => {
      // Snapshot before re-run.
      const countsBefore = await collectCounts(prisma);

      await runIdentitySeed(prisma);

      const countsAfter = await collectCounts(prisma);
      expect(countsAfter).toEqual(countsBefore);
    });

    // -----------------------------------------------------------------
    // AUTHZ-2 §5 proof 7 — platform-scope namespace separation.
    //   - The tenant scope keys do not contain any platform:* scope.
    //   - The super_admin role bundle is exactly the 3 platform:* scopes.
    //   - No tenant role bundle contains any platform:* scope.
    // AUTHZ-D4a: tenant catalog grew 47 -> 51 (+4 team-model scopes); the
    // namespace separation principle is unchanged — platform:* still
    // disjoint from the tenant slice.
    // -----------------------------------------------------------------
    it('AUTHZ-2 proof 7 — platform scope namespace is disjoint from tenant catalog (64 post-R7-BE-prereq)', async () => {
      const tenantScopes = await prisma.scope.findMany({
        where: { NOT: { key: { startsWith: 'platform:' } } },
        select: { key: true },
      });
      // 51 post-AUTHZ-D4a + 6 D5 view scopes + 2 D-AUTHZ-COMP-WRITE-1
      // edit scopes + 2 Reporting-Scope-Seed scopes (dashboard:read +
      // report:read; PR-A7 gap-and-note closure) + 3 R7 BE-prereq
      // selection scopes (selection:read / :write / :outreach;
      // Amendment v1.1 §1 Ruling 1 — outreach SoD) = 64. The previous
      // "51" was stale (D5 view scopes were not added when D5 landed);
      // D-AUTHZ corrected to 59; Reporting-Scope-Seed advances to 61;
      // R7 BE-prereq advances to 64.
      //
      // POST-R7 DRIFT (authoritative testcontainer count = 79): the non-
      // platform scope CATALOG grew past 64 without this assertion being
      // updated — Search +3, Task +2, Company-Fields +1, Job-Module +2,
      // Req-Gating +3, Settings-D1 +2 (import:read + export:read),
      // Settings-D2 +1 (audit:read), Settings-D3 +1 (tenant:admin:profile),
      // then Settings-D4 +1 (tenant:admin:sites) = 80, then §5 Auth-Hardening
      // D4 +1 (tenant:user:read:assignable) = 81, then D4b +1
      // (tenant:user:read:directory) = 82, then Domain-Enforcement P2b +1
      // (tenant:admin:domain) = 83, then TR-2a-3 +1 (identity:resolve) = 84.
      // (Distinct from SEED_SCOPE_KEYS, the full seeded catalog, which additionally
      // counts the platform:* scopes this tenant-scope query excludes — T7-P3 hygiene:
      // the earlier "=87 / 3 platform:*" literals were stale.)
      // Track 3 / E2: +7 pre_start_requirement (all non-platform). Re-derived
      // actual 96 (prior literal 85 was pre-existingly understated by 4 — F-2).
      // Track 3 / E2 v1.2.2: +1 pre_start_requirement:reopen (non-platform) → 97.
      expect(tenantScopes.length).toBe(181); // Phase 3 R-1 +1 tenant:admin:integrations → 181. // CCP A1: unchanged (the 15 new scopes are all platform:*). // ORG-UX-1 +1 document_template:author → 180. // Remediation v1.0 R3 +1 pipeline:re-add → 178+1=179. // DOC-TEMPLATE-LIB-1 T-5 −2 (sign:template:{use,manage}) → 180−2=178. // Sign S-1 +10 non-platform esign:* permission-contract scopes → 170+10=180. // TIP-E2E INC-3 A1 +1 screening:transcript:read → 169+1=170. // TIP-E2E INC-3 +4 non-platform screening:{read,create,edit,confirm} → 165+4=169. // TIP-E2E INC-1a +1 examination:create (non-platform tenant scope) → 164+1=165. // M365-SCHED-1 A1 +3 non-platform communication:meeting:{read,edit,cancel} → 161+3=164. // CRM-1 (SavedList activation) +4 saved-list:{read,create,edit,delete} (all non-platform tenant scopes) → 157+4=161. // R-SYNC union: D-EMAIL-TPL-1 (ET-4) +2 communication:template:{read,manage} + PX-V1 PX-3 +3 sign:envelope:{create,send,read} (all non-platform tenant-namespace scopes) → 152+3+2=157. // CSP PR-2: +3 client-submittal-policy:{read,write,override} (non-platform tenant scopes) → 149+3=152. DOC-3: +1 document:execute (non-platform tenant scope) → 148+1=149. // DOC-2: +4 non-platform tenant scopes (document_template:{read,manage}, document_requirement:{read,manage}); document_type:manage→document:manage rename count-neutral → 144+4=148. // DOC-1a: +3 document scopes (document:read, document:create, document_type:manage→document:manage — all non-platform tenant scopes) → 141+3=144. // TI-1D-D: +1 pipeline:resume:set (non-platform tenant scope) → 140+1=141. talent:edit:contact: +1 (non-platform tenant scope) → 139+1=140. WL-B2: +1 address:lookup (non-platform tenant scope) → 138+1=139. COMM PART A: +1 engagement:policy:override (non-platform tenant scope) → 137+1=138. COMM-C2B: +2 communication:email:send + communication:meeting:create (both non-platform) → 135+2=137. COMM-C3: +2 engagement:policy:read + engagement:policy:write (both non-platform tenant scopes) → 133+2=135. L5-P6: +1 pre_start_requirement:verify (non-platform tenant scope) → 133. L6-0: −2 assignment:create + assignment:update (both non-platform, grounded-dead) → 134−2=132. L4/P5: +2 offer:read + offer:read:financial (both non-platform) → 132+2=134. L2-I (D1): +1 integration:pipeline-mapping:write (non-platform) → 131+1=132. L2-F: +3 client-selection:create/read/transition (all non-platform) → 126+3. HYG-1: 128 − 3 removed tenant scopes (pipeline:remove, pipeline:add-activity, submittal-policy:write)
      for (const s of tenantScopes) {
        expect(s.key.startsWith('platform:')).toBe(false);
      }

      const platformScopes = await prisma.scope.findMany({
        where: { key: { startsWith: 'platform:' } },
        select: { key: true },
      });
      expect(platformScopes.map((s) => s.key).sort()).toEqual([
        'platform:admin:invite',
        'platform:approval:read', // CCP A1
        'platform:billing:amount:read', // CCP-A1 Amendment A1 (Finance amount scope)
        'platform:billing:approve', // CCP A1
        'platform:billing:read', // CCP A1
        'platform:billing:request', // CCP A1
        'platform:catalog:approve', // CCP A1
        'platform:catalog:draft', // CCP A1
        'platform:catalog:publish', // CCP A1
        'platform:catalog:read', // CCP A1
        'platform:commercial:audit:read', // CCP A1
        // DOC-TEMPLATE-LIB-1 T-2 — platform-tier document-template scopes.
        'platform:document_template:manage',
        'platform:document_template:read',
        'platform:entitlement:approve', // CCP A1
        'platform:entitlement:request', // CCP A1
        // ATI-SEP-1 A2 A-c (P1) — platform-owned matching calibration scopes.
        'platform:matching_policy:read',
        'platform:matching_policy:write',
        'platform:payment:request', // CCP-A1 Amendment A2 (Payment request scope)
        'platform:skill:manage',
        'platform:skill:read',
        'platform:subscription:approve', // CCP A1
        'platform:subscription:read', // CCP A1
        'platform:subscription:request', // CCP A1
        'platform:subscription:support', // CCP A1
        'platform:tenant:lifecycle:manage',
        'platform:tenant:provision',
        'platform:tenant:read',
      ]);

      const superAdmin = await prisma.role.findUnique({
        where: { key: 'super_admin' },
        include: { role_scopes: { include: { scope: true } } },
      });
      expect(superAdmin).not.toBeNull();
      const superAdminScopes = superAdmin!.role_scopes
        .map((rs) => rs.scope.key)
        .sort();
      expect(superAdminScopes).toEqual([
        'platform:admin:invite',
        // DOC-TEMPLATE-LIB-1 T-2 — platform-tier document-template scopes.
        'platform:document_template:manage',
        'platform:document_template:read',
        // ATI-SEP-1 A2 A-c (P1) — platform-owned matching calibration scopes.
        'platform:matching_policy:read',
        'platform:matching_policy:write',
        'platform:skill:manage',
        'platform:skill:read',
        'platform:tenant:lifecycle:manage',
        'platform:tenant:provision',
        'platform:tenant:read',
      ]);

      // No tenant role holds any platform:* scope (the DDR §13.1
      // namespace-partition tripwire). CCP A1 (§6.7.2): "tenant roles" are every role
      // OUTSIDE PLATFORM_ROLE_KEYS (super_admin + the 6 CCP platform roles), not every
      // role but super_admin.
      const tenantRoles = await prisma.role.findMany({
        where: { key: { notIn: [...PLATFORM_ROLE_KEYS] } },
        include: { role_scopes: { include: { scope: true } } },
      });
      expect(tenantRoles.length).toBeGreaterThan(0);
      for (const r of tenantRoles) {
        for (const rs of r.role_scopes) {
          expect(rs.scope.key.startsWith('platform:')).toBe(false);
        }
      }
      // ...and, symmetrically, every PLATFORM_ROLE_KEYS role holds ONLY platform:* scopes.
      const platformRoles = await prisma.role.findMany({
        where: { key: { in: [...PLATFORM_ROLE_KEYS] } },
        include: { role_scopes: { include: { scope: true } } },
      });
      expect(platformRoles.map((r) => r.key).sort()).toEqual([...PLATFORM_ROLE_KEYS].sort());
      for (const r of platformRoles) {
        expect(r.role_scopes.length).toBeGreaterThan(0);
        for (const rs of r.role_scopes) {
          expect(rs.scope.key.startsWith('platform:')).toBe(true);
        }
      }
    });

    // Requisition Lane 1-A — proof 6c (grant-withheld). requisition:create:establish
    // exists in the seeded catalog (128) but is granted to NO role at all — it is
    // CATALOG-ONLY in v1 (held programmatically by system/bootstrap + test
    // helpers). No human tenant role (recruiter / recruiting_manager /
    // delivery_manager / account_manager) can establish a non-draft requisition
    // via the manual create path.
    it('L1-A — requisition:create:establish is catalog-present but granted to ZERO roles', async () => {
      const establish = await prisma.scope.findUnique({
        where: { key: 'requisition:create:establish' },
        include: { role_scopes: { include: { role: true } } },
      });
      // Catalog membership: the scope EXISTS (net-new this slice).
      expect(establish).not.toBeNull();
      // Grant-withheld: ZERO RoleScope rows reference it — no role, human or
      // otherwise, holds it in the seed.
      expect(establish!.role_scopes).toEqual([]);
      const grantedRoles = establish!.role_scopes.map((rs) => rs.role.key);
      for (const human of [
        'recruiter',
        'recruiting_manager',
        'delivery_manager',
        'account_manager',
        'tenant_admin',
        'tenant_owner',
      ]) {
        expect(grantedRoles).not.toContain(human);
      }
    });

    // Settings Rebuild D1 — THE LIVE-REACHABILITY PROOF (count-free, so it
    // never inherits the HK-INTEGRATION-SPEC-COMP-STALE sorted-list rot).
    // Closes the chain that makes the settings Import + Export sections LIVE:
    //   seed grants tenant_admin {import:read, export:read}  ── proven here ──▶
    //   a real admin login mints a JWT from these resolved scopes ──▶
    //   GET /v1/imports + /v1/exports/:entity return 200 (not 403)
    //     ── proven by apps/ats-service ats-batch7 + ats-batch8 integration specs.
    it('Settings-D1 — seeded tenant_admin RESOLVES import:read + export:read (live-reachability)', async () => {
      const adminScopes = await roleSvc.getScopesByUserAndTenant({
        user_id: SEED_IDS.user_admin,
        tenant_id: SEED_IDS.tenant,
      });
      expect(adminScopes).toContain('import:read');
      expect(adminScopes).toContain('export:read');
    });

    // -----------------------------------------------------------------
    // AUTHZ-2 §5 proof 8 — no tenant-permission regression from the
    // platform tier. The tenant catalog was the AUTHZ-1b 12-role staffing
    // set; Settings S4 grows it to 13 by adding auditor_with_financials
    // (the gated see-all-comp grant). The kept-role bundles are still
    // byte-identical (no A2-A8 regression).
    // -----------------------------------------------------------------
    it('Settings S4 — tenant 13-role catalog (AUTHZ-1b staffing set + auditor_with_financials), no platform leakage', async () => {
      // PX-V1 PX-3 — exclude the E-Sign product roles (esign_*) as well: like
      // super_admin they are namespace-separate from the ATS staffing catalog.
      const tenantRoles = await prisma.role.findMany({
        // CCP A1 (TD-A1-2): exclude the whole platform partition (PLATFORM_ROLE_KEYS), not
        // only super_admin, so the 6 CCP platform roles do not count as tenant roles.
        where: { key: { notIn: [...PLATFORM_ROLE_KEYS] }, NOT: { key: { startsWith: 'sign_' } } },
        select: { key: true },
      });
      // IC-3 PR-7 — +1 org_admin (product-neutral organization administrator) → 14 tenant roles.
      expect(tenantRoles.length).toBe(14);
    });

    // -----------------------------------------------------------------
    // AUTHZ-2 §5 proof 2 supporting — the sentinel platform Tenant is
    // seeded (Lead ruling 2 B1).
    // -----------------------------------------------------------------
    it('AUTHZ-2 sentinel — the platform Tenant row exists with name "Aramo Platform"', async () => {
      const sentinel = await prisma.tenant.findUnique({
        where: { id: SEED_IDS.platform_tenant },
      });
      expect(sentinel).not.toBeNull();
      expect(sentinel?.name).toBe('Aramo Platform');
      expect(sentinel?.is_active).toBe(true);
    });

    // -----------------------------------------------------------------
    // Tests 12–14 — service surfaces against seeded DB
    // -----------------------------------------------------------------

    it('test 12 — resolveUser resolves the seed admin via cognito provider_subject', async () => {
      const user = await identitySvc.resolveUser({
        provider: 'cognito',
        provider_subject: SEED_COGNITO_SUB,
      });
      expect(user?.id).toBe(SEED_IDS.user_admin);
      expect(user?.email).toBe(SEED_ADMIN_EMAIL);
    });

    it('test 12b — resolveUser returns null for an unknown provider_subject', async () => {
      const user = await identitySvc.resolveUser({
        provider: 'cognito',
        provider_subject: 'never-issued-sub',
      });
      expect(user).toBeNull();
    });

    it('test 13 — getTenantsByUser returns the seed tenant for the seed admin', async () => {
      const tenants = await tenantSvc.getTenantsByUser({ user_id: SEED_IDS.user_admin });
      expect(tenants).toHaveLength(1);
      expect(tenants[0]?.id).toBe(SEED_IDS.tenant);
    });

    // Company-Fields v1.1 — §4 LOAD-BEARING gate 3 (grant-table). The
    // company:read_commercial scope is granted to EXACTLY the agency-economics
    // tier (tenant_admin + tenant_owner + account_manager) and to NO other
    // role — base recruiter and the delivery tier (recruiting_manager /
    // lead_recruiter / delivery_manager) are asserted ABSENT.
    it('Company-Fields v1.1 — grant-table: company:read_commercial → {tenant_admin, tenant_owner, account_manager} only', async () => {
      const rows = await prisma.roleScope.findMany({
        where: { scope: { key: 'company:read_commercial' } },
        include: { role: { select: { key: true } } },
      });
      const grantedRoles = rows.map((r) => r.role.key).sort();
      // ROLES-1 PR-2 — the …0010 row is ats_admin; tenant_admin inherits every ats_admin scope.
      expect(grantedRoles).toEqual([
        'account_manager',
        'ats_admin',
        'tenant_admin',
        'tenant_owner',
      ]);
      // Explicit absence assertions (the moat — no margin visibility creep).
      for (const role of [
        'recruiter',
        'recruiting_manager',
        'lead_recruiter',
        'delivery_manager',
        'sourcer',
        'back_office',
        'finance',
        'auditor',
        'candidate',
      ]) {
        expect(grantedRoles).not.toContain(role);
      }
    });

    // Job-Module (LB-4) + PR-A1 — §4 LOAD-BEARING grant-table proof.
    // requisition:edit:financials stays the agency-economics tier only
    // ({TA, TO, AM}). PR-A1 Requisition-Gating Rework (Option C) adds
    // delivery_manager to requisition:view:financials (DM sees the financial
    // fields — consistent with seeing bill/margin — but does NOT edit them).
    // The per-scope expected holder-set differs for view vs edit.
    for (const { scopeKey, expected } of [
      {
        scopeKey: 'requisition:view:financials',
        expected: ['account_manager', 'ats_admin', 'delivery_manager', 'tenant_admin', 'tenant_owner'],
      },
      {
        scopeKey: 'requisition:edit:financials',
        expected: ['account_manager', 'ats_admin', 'tenant_admin', 'tenant_owner'],
      },
    ]) {
      it(`Job-Module/PR-A1 — grant-table: ${scopeKey} → {${expected.join(', ')}}`, async () => {
        const rows = await prisma.roleScope.findMany({
          where: { scope: { key: scopeKey } },
          include: { role: { select: { key: true } } },
        });
        const grantedRoles = rows.map((r) => r.role.key).sort();
        expect(grantedRoles).toEqual([...expected].sort());
        const forbidden = [
          'recruiter',
          'recruiting_manager',
          'lead_recruiter',
          'sourcer',
          'back_office',
          'finance',
          'auditor',
          'candidate',
        ].filter((r) => !expected.includes(r));
        for (const role of forbidden) {
          expect(grantedRoles).not.toContain(role);
        }
      });
    }

    // Company-Fields v1.1 — §4 gate 5 (backward-compat) is proven elsewhere:
    // the migration's `ADD COLUMN ... NOT NULL DEFAULT` clauses backfill
    // existing rows (status='active', exclusivity=false, tags='{}') at the DB
    // layer, and the CompanyForm specs prove the "existing-shaped
    // create/update behaves identically" path (minimal CREATE body + empty
    // no-change PATCH). The company table is not in this identity-only
    // testcontainer, so no Company-row assertion is made here.

    it('test 14 — getScopesByUserAndTenant returns tenant_admin scope set (112 scopes; TI-1D-D pipeline:resume:set + Track4/T4-D assignment + Track5/T5-P1 assignment:commercials + Track7/T7-P1 placement:permanent + Track7/T7-P2 placement:remedy:resolve + Track8/T8-P2 requisition:import)', async () => {
      const scopes = await roleSvc.getScopesByUserAndTenant({
        user_id: SEED_IDS.user_admin,
        tenant_id: SEED_IDS.tenant,
      });
      const sorted = [...scopes].sort();
      // HK-IDENT-SCOPES: tenant_admin gained the 6 deferred ATS scopes
      // (recruiter+ includes tenant_admin). 37 + 6 = 43.
      // AUTHZ-D4a: tenant_admin gains the 4 team-model scopes. 43 + 4 = 47.
      // Track4/T4-D: +4 assignment:* -> 93. Track5/T5-P1: +2 assignment:commercials
      // -> 95. Track8/T8-P2: +2 requisition:import:* -> 97.
      // ROLES-1 PR-2 (§6) — the dev admin holds ats_admin + tenant_admin: the union is the
      // pre-ROLES-1 set + the Sign admin set (sign:billing:manage and sign:template:* excluded).
      expect(sorted).toEqual(withRoles1AdminSign([
        'activity:create',
        'activity:read',
        'activity:redact',
        'address:lookup',
        'assignment:commercials:approve',
        'assignment:commercials:read',
        'assignment:commercials:write',        'assignment:end',
        'assignment:extend',
        'assignment:read',        'attachment:create',
        'attachment:delete',
        'attachment:read',
        'audit:read',
        'auth:session:read',
        'calendar:event-create',
        'calendar:event-delete',
        'calendar:event-edit',
        'client-selection:create',
        'client-selection:interview:schedule',
        'client-selection:interview:transition',
        'client-selection:read',
        'client-selection:transition',
        'client-submittal-policy:override',
        'client-submittal-policy:read',
        'client-submittal-policy:write',
        'communication:disposition:write',
        'communication:email:send',
        'communication:meeting:cancel',
        'communication:meeting:create',
        'communication:meeting:edit',
        'communication:meeting:read',
        'communication:notes:write',
        'communication:read',
        'communication:template:manage',
        'communication:template:read',
        'communication:voice:call',
        'company:assign',
        'company:create',
        'company:delete',
        'company:edit',
        'company:read',
        'company:read:all',
        'company:read_commercial',
        'company:search',
        'compensation:edit:bill',
        'compensation:edit:pay',
        'compensation:view:bill',
        'compensation:view:margin:percent',
        'compensation:view:pay',
        'compensation:view:revenue',
        'compensation:view:spread:amount',
        'compensation:view:spread:percent',
        'consent:decision-log:read',
        'consent:read',
        'consent:write',
        'contact:create',
        'contact:delete',
        'contact:edit',
        'contact:read',
        'contact:search',
        'dashboard:read',
        'document:create',
        'document:execute',
        'document:manage',
        'document:read',
        'document_requirement:manage',
        'document_requirement:read',
        'document_template:author', // ORG-UX-1 §4.1
        'document_template:manage',
        'document_template:read',
        'engagement:policy:override',
        'engagement:policy:read',
        'engagement:policy:write',
        'examination:create',
        'examination:read',
        'export:read',
        'identity:resolve',
        'identity:tenant:read',
        'identity:user:read',
        'import:read',
        'integration:pipeline-mapping:write',
        'integration:read',
        'integration:write',
        'offer:create',
        'offer:read',
        'offer:read:financial',
        'offer:transition',
        'org:manage',
        'pipeline:add',
        'pipeline:change-status',
        'pipeline:re-add', // Remediation v1.0 R3 (DEF-15(b))
        'pipeline:read',
        'pipeline:resume:set',
        'placement:activate',
        'placement:create',
        'placement:permanent:read',
        'placement:permanent:terms:write',
        'placement:permanent:transition',
        'placement:read',
        'placement:remedy:resolve',
        'placement:replace',
        'placement:terminate',
        'placement:transition',
        'pre_start_requirement:act',
        'pre_start_requirement:configure',
        'pre_start_requirement:publish',
        'pre_start_requirement:read',
        'report:read',
        'requisition:approve',
        'requisition:assign',
        'requisition:create',
        'requisition:delete',
        'requisition:edit',
        'requisition:edit:financials',
        'requisition:import:read',
        'requisition:import:write',
        'requisition:profile:edit',
        'requisition:profile:generate',
        'requisition:read',
        'requisition:read:all',
        'requisition:search',
        'requisition:view:financials',
        'saved-list:create',
        'saved-list:delete',
        'saved-list:edit',
        'saved-list:read',
        'selection:outreach',
        'selection:read',
        'selection:write',
        'submittal:approve',
        'submittal:create',
        'talent:create',
        'talent:delete',
        'talent:edit',
        'talent:edit:contact',
        'talent:read',
        'talent:search',
        'task:read',
        'task:write',
        'team:manage',
        'tenant:admin:domain',
        'tenant:admin:integrations', // Phase 3 (LOCKED) R-1 — tenant_owner + tenant_admin.
        'tenant:admin:profile',
        'tenant:admin:settings',
        'tenant:admin:sites',
        'tenant:admin:user-manage',
        'tenant:user:read:assignable',
        'tenant:user:read:directory',
      ]));
    });

    // -----------------------------------------------------------------
    // Tests 15 + 16 — IdentityAuditEvent keyset traversal
    // -----------------------------------------------------------------

    it('test 15 — tenant-scoped keyset traversal with identical created_at, paginates without skips/duplicates', async () => {
      const SUBJECT = '30000000-3333-7333-8333-300000000001';
      const SAME_TS = new Date('2026-05-12T12:00:00.000Z');
      const N = 7;

      // Insert N tenant-scoped events sharing identical created_at. We bypass
      // the auditRepo here so we can pin created_at exactly; the (created_at
      // DESC, id DESC) ordering invariant requires keys be distinct on `id`.
      const ids: string[] = [];
      for (let i = 0; i < N; i++) {
        const id = uuidv7();
        ids.push(id);
        await prisma.identityAuditEvent.create({
          data: {
            id,
            tenant_id: TENANT_KEYSET,
            actor_id: SEED_IDS.service_account_system,
            actor_type: 'system',
            event_type: 'identity.membership.created', // tenant-scoped per §6
            subject_id: SUBJECT,
            event_payload: { i } as never,
            created_at: SAME_TS,
          },
        });
      }

      const pageSize = 3;
      // Helper: paginate using the cursor util through the tenant-scoped index.
      const seen: string[] = [];
      let cursor: { created_at: Date; event_id: string } | undefined;
      let safety = 10;
      while (safety-- > 0) {
        const where: Record<string, unknown> = {
          tenant_id: TENANT_KEYSET,
          subject_id: SUBJECT,
        };
        if (cursor !== undefined) {
          where['OR'] = [
            { created_at: { lt: cursor.created_at } },
            {
              AND: [
                { created_at: cursor.created_at },
                { id: { lt: cursor.event_id } },
              ],
            },
          ];
        }
        const rows = await prisma.identityAuditEvent.findMany({
          where,
          orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
          take: pageSize + 1,
        });
        const hasMore = rows.length > pageSize;
        const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
        for (const r of pageRows) seen.push(r.id);
        if (!hasMore) break;
        const last = pageRows[pageRows.length - 1];
        if (last === undefined) break;
        const encoded = encodeCursor({ created_at: last.created_at, event_id: last.id });
        cursor = decodeCursor(encoded);
      }

      // Ordering: ids descending (UUID v7 is time-ordered; we used uuidv7).
      const expectedOrder = [...ids].sort().reverse();
      expect(seen).toEqual(expectedOrder);
      // No duplicates.
      expect(new Set(seen).size).toBe(N);
    });

    it('test 16 — global keyset traversal with tenant_id null, paginates without skips/duplicates', async () => {
      const SUBJECT = '30000000-3333-7333-8333-300000000002';
      const SAME_TS = new Date('2026-05-12T13:00:00.000Z');
      const N = 5;

      const ids: string[] = [];
      for (let i = 0; i < N; i++) {
        const id = uuidv7();
        ids.push(id);
        await prisma.identityAuditEvent.create({
          data: {
            id,
            tenant_id: null,
            actor_id: SEED_IDS.service_account_system,
            actor_type: 'system',
            event_type: 'identity.role.created', // global per §6
            subject_id: SUBJECT,
            event_payload: { i } as never,
            created_at: SAME_TS,
          },
        });
      }

      const pageSize = 2;
      const seen: string[] = [];
      let cursor: { created_at: Date; event_id: string } | undefined;
      let safety = 10;
      while (safety-- > 0) {
        const where: Record<string, unknown> = {
          tenant_id: null,
          subject_id: SUBJECT,
        };
        if (cursor !== undefined) {
          where['OR'] = [
            { created_at: { lt: cursor.created_at } },
            {
              AND: [
                { created_at: cursor.created_at },
                { id: { lt: cursor.event_id } },
              ],
            },
          ];
        }
        const rows = await prisma.identityAuditEvent.findMany({
          where,
          orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
          take: pageSize + 1,
        });
        const hasMore = rows.length > pageSize;
        const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
        for (const r of pageRows) seen.push(r.id);
        if (!hasMore) break;
        const last = pageRows[pageRows.length - 1];
        if (last === undefined) break;
        const encoded = encodeCursor({ created_at: last.created_at, event_id: last.id });
        cursor = decodeCursor(encoded);
      }

      const expectedOrder = [...ids].sort().reverse();
      expect(seen).toEqual(expectedOrder);
      expect(new Set(seen).size).toBe(N);
    });

    // -----------------------------------------------------------------
    // Test 17 — scope catalog correctness
    // -----------------------------------------------------------------

    it('test 17 — scope catalog correctness: 12-role staffing catalog + TI-1D-D pipeline:resume:set (tenant_admin 112, recruiter 62, candidate 7, tenant_owner 112, account_manager 87, sourcer 26, finance 10, auditor 5, recruiting_manager 57, delivery_manager 33, lead_recruiter 54, back_office 25)', async () => {
      // tenant_admin scope set (47 post AUTHZ-D4a; 43 + 4 team-model scopes)
      const adminScopes = await roleSvc.getScopesByUserAndTenant({
        user_id: SEED_IDS.user_admin,
        tenant_id: SEED_IDS.tenant,
      });
      // ROLES-1 PR-2 (§6) — the dev admin holds ats_admin + tenant_admin: the union is the
      // pre-ROLES-1 set + the Sign admin set (sign:billing:manage and sign:template:* excluded).
      expect([...adminScopes].sort()).toEqual(withRoles1AdminSign([
        'activity:create',
        'activity:read',
        'activity:redact',
        'address:lookup',
        'assignment:commercials:approve',
        'assignment:commercials:read',
        'assignment:commercials:write',        'assignment:end',
        'assignment:extend',
        'assignment:read',        'attachment:create',
        'attachment:delete',
        'attachment:read',
        'audit:read',
        'auth:session:read',
        'calendar:event-create',
        'calendar:event-delete',
        'calendar:event-edit',
        'client-selection:create',
        'client-selection:interview:schedule',
        'client-selection:interview:transition',
        'client-selection:read',
        'client-selection:transition',
        'client-submittal-policy:override',
        'client-submittal-policy:read',
        'client-submittal-policy:write',
        'communication:disposition:write',
        'communication:email:send',
        'communication:meeting:cancel',
        'communication:meeting:create',
        'communication:meeting:edit',
        'communication:meeting:read',
        'communication:notes:write',
        'communication:read',
        'communication:template:manage',
        'communication:template:read',
        'communication:voice:call',
        'company:assign',
        'company:create',
        'company:delete',
        'company:edit',
        'company:read',
        'company:read:all',
        'company:read_commercial',
        'company:search',
        'compensation:edit:bill',
        'compensation:edit:pay',
        'compensation:view:bill',
        'compensation:view:margin:percent',
        'compensation:view:pay',
        'compensation:view:revenue',
        'compensation:view:spread:amount',
        'compensation:view:spread:percent',
        'consent:decision-log:read',
        'consent:read',
        'consent:write',
        'contact:create',
        'contact:delete',
        'contact:edit',
        'contact:read',
        'contact:search',
        'dashboard:read',
        'document:create',
        'document:execute',
        'document:manage',
        'document:read',
        'document_requirement:manage',
        'document_requirement:read',
        'document_template:author', // ORG-UX-1 §4.1
        'document_template:manage',
        'document_template:read',
        'engagement:policy:override',
        'engagement:policy:read',
        'engagement:policy:write',
        'examination:create',
        'examination:read',
        'export:read',
        'identity:resolve',
        'identity:tenant:read',
        'identity:user:read',
        'import:read',
        'integration:pipeline-mapping:write',
        'integration:read',
        'integration:write',
        'offer:create',
        'offer:read',
        'offer:read:financial',
        'offer:transition',
        'org:manage',
        'pipeline:add',
        'pipeline:change-status',
        'pipeline:re-add', // Remediation v1.0 R3 (DEF-15(b))
        'pipeline:read',
        'pipeline:resume:set',
        'placement:activate',
        'placement:create',
        'placement:permanent:read',
        'placement:permanent:terms:write',
        'placement:permanent:transition',
        'placement:read',
        'placement:remedy:resolve',
        'placement:replace',
        'placement:terminate',
        'placement:transition',
        'pre_start_requirement:act',
        'pre_start_requirement:configure',
        'pre_start_requirement:publish',
        'pre_start_requirement:read',
        'report:read',
        'requisition:approve',
        'requisition:assign',
        'requisition:create',
        'requisition:delete',
        'requisition:edit',
        'requisition:edit:financials',
        'requisition:import:read',
        'requisition:import:write',
        'requisition:profile:edit',
        'requisition:profile:generate',
        'requisition:read',
        'requisition:read:all',
        'requisition:search',
        'requisition:view:financials',
        'saved-list:create',
        'saved-list:delete',
        'saved-list:edit',
        'saved-list:read',
        'selection:outreach',
        'selection:read',
        'selection:write',
        'submittal:approve',
        'submittal:create',
        'talent:create',
        'talent:delete',
        'talent:edit',
        'talent:edit:contact',
        'talent:read',
        'talent:search',
        'task:read',
        'task:write',
        'team:manage',
        'tenant:admin:domain',
        'tenant:admin:integrations', // Phase 3 (LOCKED) R-1 — tenant_owner + tenant_admin.
        'tenant:admin:profile',
        'tenant:admin:settings',
        'tenant:admin:sites',
        'tenant:admin:user-manage',
        'tenant:user:read:assignable',
        'tenant:user:read:directory',
      ]));

      // recruiter scope set (31 post HK-IDENT-SCOPES; 26 + 5 — all new
      // ATS scopes except requisition:assign, which is tenant_admin only).
      // Ruling 1 uniform divergence preserved (NO :delete, NO :read:all,
      // NO pipeline:remove, NO tenant:admin:*); attachment:delete is the
      // bounded Ruling 1 carve-out for junction/link deletes.
      const recruiterRoleScopes = await prisma.roleScope.findMany({
        where: { role: { key: 'recruiter' } },
        include: { scope: true },
      });
      const recruiterKeys = [...new Set(recruiterRoleScopes.map((r) => r.scope.key))].sort();
      expect(recruiterKeys).toEqual([
        'offer:create',
        'offer:read',
        'offer:read:financial',
        'offer:transition',
        'activity:create',
        'activity:read',
        'address:lookup',
        'assignment:read',
        'attachment:create',
        'attachment:delete',
        'attachment:read',
        'auth:session:read',
        'calendar:event-create',
        'calendar:event-edit',
        'client-selection:create',
        'client-selection:interview:schedule',
        'client-selection:interview:transition',
        'client-selection:read',
        'client-selection:transition',
        'communication:disposition:write',
        'communication:email:send',
        'communication:meeting:cancel',
        'communication:meeting:create',
        'communication:meeting:edit',
        'communication:meeting:read',
        'communication:notes:write',
        'communication:read',
        'communication:template:read',
        'communication:voice:call',
        'company:create',
        'company:edit',
        'company:read',
        'company:search',
        'compensation:view:pay',
        'consent:decision-log:read',
        'consent:read',
        'consent:write',
        'contact:create',
        'contact:edit',
        'contact:read',
        'contact:search',
        'dashboard:read',
        'document:create',
        'document:execute',
        'document:read',
        'document_requirement:read',
        'document_template:read',
        'saved-list:create',
        'saved-list:edit',
        'saved-list:read',
        // TIP-E2E INC-3 (ARAMO-TIP-E2E-INC-3-v1.0-LOCKED §8) — screening scopes.
        'screening:confirm',
        'screening:create',
        'screening:edit',
        'screening:read',
        'screening:transcript:read',
        'selection:outreach',
        'selection:read',
        'selection:write',
        'examination:create',
        'examination:read',
        'import:read',
        'pipeline:add',
        'pipeline:change-status',
        'pipeline:read',
        'pipeline:resume:set',
        'placement:create',
        'placement:permanent:read',
        'placement:read',
        'placement:transition',
        'pre_start_requirement:act',
        'pre_start_requirement:read',
        'report:read',
        'requisition:create',
        'requisition:import:read',
        'requisition:read',
        'requisition:search',
        'submittal:approve',
        'submittal:create',
        'talent:create',
        'talent:edit',
        'talent:read',
        'talent:search',
        'task:read',
        'task:write',
        'tenant:user:read:assignable',
        'tenant:user:read:directory',
      ].sort());

      // Ruling 1 EXPLICIT DIVERGENCE ASSERTIONS — recruiter must NOT
      // have any destructive (`:delete` on owning entity) or see-all
      // (`:read:all`) scope, nor any tenant_admin-only scope (incl.
      // requisition:assign, HK-IDENT-SCOPES tenant_admin tier).
      const FORBIDDEN_FOR_RECRUITER = [
        'talent:delete',
        'company:delete',
        'contact:delete',
        'requisition:delete',
        'calendar:event-delete',
        'requisition:read:all',
        'requisition:assign',
        'tenant:admin:user-manage',
        'tenant:admin:settings',
        'tenant:admin:sites',
        // AUTHZ-D4a — recruiter has NO team-model mechanism scopes
        // and NO see-all (company:read:all stays TA+TO).
        'company:assign',
        'org:manage',
        'team:manage',
        'company:read:all',
        // PR-A1 Requisition-Gating Rework — recruiter is read-only on
        // requisitions + compensation: NO requisition:edit, NO
        // compensation:edit:pay, NO compensation:view:bill (sees pay, not
        // bill), and NO status-only/profile affordances.
        'requisition:edit',
        'compensation:edit:pay',
        'compensation:view:bill',
        'requisition:edit:status',
        'requisition:profile:generate',
        'requisition:profile:edit',
      ];
      for (const forbidden of FORBIDDEN_FOR_RECRUITER) {
        expect(
          recruiterKeys,
          `recruiter must NOT carry '${forbidden}' per A1a-2 Ruling 1 uniform divergence`,
        ).not.toContain(forbidden);
      }

      // AUTHZ-1b: viewer role retired — its bundle assertion removed.

      // PR-A1a Ruling 3: candidate scope set (portal-only, 4 scopes)
      const candidateRoleScopes = await prisma.roleScope.findMany({
        where: { role: { key: 'candidate' } },
        include: { scope: true },
      });
      const candidateKeys = [...new Set(candidateRoleScopes.map((r) => r.scope.key))].sort();
      expect(candidateKeys).toEqual([
        'portal:consent:read',
        'portal:consent:write',
        'portal:dispute:read',
        'portal:dispute:write',
        'portal:profile:edit',
        'portal:profile:read',
        'portal:verification:read',
      ]);

      // Track 3 / E3 (§11 amendment) — EXPLICIT, NAMED placement-exclusion proof.
      // `candidate` is the SINGLE canonical portal-facing bundle (its all-portal
      // composition is proven structurally in portal-role-scope-parity.spec.ts).
      // It must resolve to ZERO placement:* scopes, and this assertion NAMES the
      // role, so any future placement grant to the portal bundle fails HERE and
      // identifies the exact leaked bundle — not a generic "all other roles" sweep.
      // reason_detail (E3 PII-bearing evidence) is only reachable via a placement
      // scope, so zero placement scopes ⇒ the portal principal can reach no
      // placement reason discovery, read, or event evidence.
      expect(
        candidateKeys.filter((k) => k.startsWith('placement:')),
        'the candidate/portal bundle must carry ZERO placement:* scopes (E3 §11)',
      ).toEqual([]);
      // The portal bundle is exactly the seven portal:* scopes above — no
      // placement:read / :transition / :activate / :terminate / :create leaked in.
      expect(candidateKeys.every((k) => k.startsWith('portal:'))).toBe(true);

      // ====================================================================
      // AUTHZ-1 / AUTHZ-1b — 9 staffing-tenant role bundles (assembled
      // from the live 47-scope catalog; no new scope keys added). Bundle
      // composition is the catalog LOCK; any change requires a directive
      // amendment + Lead approval. AUTHZ-1b ruling: management roles get
      // OPERATIONAL bundles; their "broader visibility" comes from the
      // TEAM MODEL (D4b), NEVER a see-all scope here.
      // ====================================================================

      // Helper: assert a role's bundle by role.key.
      const expectRoleScopes = async (
        roleKey: string,
        expected: string[],
      ): Promise<void> => {
        const rows = await prisma.roleScope.findMany({
          where: { role: { key: roleKey } },
          include: { scope: true },
        });
        const keys = [...new Set(rows.map((r) => r.scope.key))].sort();
        expect(keys, `role ${roleKey} bundle`).toEqual([...expected].sort());
      };

      // tenant_owner — 47 scopes (post-AUTHZ-D4a; 43 + 4 team-model scopes).
      // Owner = Admin scope set incl. the AUTHZ-D4a top-tier additions.
      // ROLES-1 PR-2 (§3.2) — + the Sign owner set (incl. sign:billing:manage, no sign:template:*).
      await expectRoleScopes('tenant_owner', [...ROLES1_OWNER_SIGN_SCOPES, ...[
        'activity:create',
        'activity:read',
        'activity:redact',
        'address:lookup',
        'assignment:commercials:approve',
        'assignment:commercials:read',
        'assignment:commercials:write',        'assignment:end',
        'assignment:extend',
        'assignment:read',        'attachment:create',
        'attachment:delete',
        'attachment:read',
        'audit:read',
        'auth:session:read',
        'calendar:event-create',
        'calendar:event-delete',
        'calendar:event-edit',
        'client-selection:create',
        'client-selection:interview:schedule',
        'client-selection:interview:transition',
        'client-selection:read',
        'client-selection:transition',
        'client-submittal-policy:override',
        'client-submittal-policy:read',
        'client-submittal-policy:write',
        'communication:disposition:write',
        'communication:email:send',
        'communication:meeting:cancel',
        'communication:meeting:create',
        'communication:meeting:edit',
        'communication:meeting:read',
        'communication:notes:write',
        'communication:read',
        'communication:template:manage',
        'communication:template:read',
        'communication:voice:call',
        'company:assign',
        'company:create',
        'company:delete',
        'company:edit',
        'company:read',
        'company:read:all',
        'company:read_commercial',
        'company:search',
        'compensation:edit:bill',
        'compensation:edit:pay',
        'compensation:view:bill',
        'compensation:view:margin:percent',
        'compensation:view:pay',
        'compensation:view:revenue',
        'compensation:view:spread:amount',
        'compensation:view:spread:percent',
        'consent:decision-log:read',
        'consent:read',
        'consent:write',
        'contact:create',
        'contact:delete',
        'contact:edit',
        'contact:read',
        'contact:search',
        'dashboard:read',
        'document:create',
        'document:execute',
        'document:manage',
        'document:read',
        'document_requirement:manage',
        'document_requirement:read',
        'document_template:author', // ORG-UX-1 §4.1
        'document_template:manage',
        'document_template:read',
        'saved-list:create',
        'saved-list:delete',
        'saved-list:edit',
        'saved-list:read',
        'selection:outreach',
        'selection:read',
        'selection:write',
        'engagement:policy:override',
        'engagement:policy:read',
        'engagement:policy:write',
        'examination:create',
        'examination:read',
        'export:read',
        'identity:resolve',
        'identity:tenant:read',
        'identity:user:read',
        'import:read',
        'integration:pipeline-mapping:write',
        'integration:read',
        'integration:write',
        'offer:create',
        'offer:read',
        'offer:read:financial',
        'offer:transition',
        'org:manage',
        'pipeline:add',
        'pipeline:change-status',
        'pipeline:re-add', // Remediation v1.0 R3 (DEF-15(b))
        'pipeline:read',
        'pipeline:resume:set',
        'placement:activate',
        'placement:create',
        'placement:permanent:read',
        'placement:permanent:terms:write',
        'placement:permanent:transition',
        'placement:read',
        'placement:remedy:resolve',
        'placement:replace',
        'placement:terminate',
        'placement:transition',
        'pre_start_requirement:act',
        'pre_start_requirement:configure',
        'pre_start_requirement:publish',
        'pre_start_requirement:read',
        'report:read',
        'requisition:approve',
        'requisition:assign',
        'requisition:create',
        'requisition:delete',
        'requisition:edit',
        'requisition:edit:financials',
        'requisition:import:read',
        'requisition:import:write',
        'requisition:profile:edit',
        'requisition:profile:generate',
        'requisition:read',
        'requisition:read:all',
        'requisition:search',
        'requisition:view:financials',
        'submittal:approve',
        'submittal:create',
        'talent:create',
        'talent:delete',
        'talent:edit',
        'talent:edit:contact',
        'talent:read',
        'talent:search',
        'task:read',
        'task:write',
        'team:manage',
        'tenant:admin:domain',
        'tenant:admin:integrations', // Phase 3 (LOCKED) R-1 — tenant_owner + tenant_admin.
        'tenant:admin:profile',
        'tenant:admin:settings',
        'tenant:admin:sites',
        'tenant:admin:user-manage',
        'tenant:user:read:assignable',
        'tenant:user:read:directory',
      ]]);

      // account_manager — 35 scopes (Recruiter's 31 operational set +
      // tenant:admin:user-manage + requisition:assign + AUTHZ-D4a's
      // company:assign + team:manage). AM is the client-ownership anchor
      // (Amendment §5.4 + D4a Lead ruling 6); three AM-specific
      // delegations: user/membership mgmt, requisition:assign, and the
      // D4a client-ownership mechanisms.
      await expectRoleScopes('account_manager', [
        'document_template:author', // ORG-UX-1 §4.1
        'offer:create',
        'offer:read',
        'offer:read:financial',
        'offer:transition',
        'activity:create',
        'activity:read',
        'address:lookup',
        'assignment:commercials:approve',
        'assignment:commercials:read',
        'assignment:commercials:write',        'assignment:end',
        'assignment:extend',
        'assignment:read',        'attachment:create',
        'attachment:delete',
        'attachment:read',
        'auth:session:read',
        'calendar:event-create',
        'calendar:event-edit',
        'client-selection:create',
        'client-selection:interview:schedule',
        'client-selection:interview:transition',
        'client-selection:read',
        'client-selection:transition',
        'communication:disposition:write',
        'communication:email:send',
        'communication:meeting:cancel',
        'communication:meeting:create',
        'communication:meeting:edit',
        'communication:meeting:read',
        'communication:notes:write',
        'communication:read',
        'communication:template:read',
        'communication:voice:call',
        'company:assign',
        'company:create',
        'company:edit',
        'company:read',
        'company:read_commercial',
        'company:search',
        'compensation:edit:bill',
        'compensation:view:bill',
        'compensation:view:margin:percent',
        'compensation:view:revenue',
        'compensation:view:spread:percent',
        'consent:decision-log:read',
        'consent:read',
        'consent:write',
        'contact:create',
        'contact:edit',
        'contact:read',
        'contact:search',
        'dashboard:read',
        'document:create',
        'document:execute',
        'document:read',
        'document_requirement:read',
        'document_template:read',
        'saved-list:create',
        'saved-list:edit',
        'saved-list:read',
        'selection:outreach',
        'selection:read',
        'selection:write',
        'examination:create',
        'examination:read',
        'import:read',
        'pipeline:add',
        'pipeline:change-status',
        'pipeline:read',
        'pipeline:resume:set',
        'placement:activate',
        'placement:create',
        'placement:permanent:read',
        'placement:permanent:terms:write',
        'placement:permanent:transition',
        'placement:read',
        'placement:remedy:resolve',
        'placement:replace',
        'placement:terminate',
        'placement:transition',
        'pre_start_requirement:act',
        'pre_start_requirement:read',
        'pre_start_requirement:waive_advisory',
        'report:read',
        'requisition:approve',
        'requisition:assign',
        'requisition:create',
        'requisition:edit',
        'requisition:edit:financials',
        'requisition:edit:status',
        'requisition:import:read',
        'requisition:import:write',
        'requisition:profile:edit',
        'requisition:profile:generate',
        'requisition:read',
        'requisition:search',
        'requisition:view:financials',
        'submittal:approve',
        'submittal:create',
        'talent:create',
        'talent:edit',
        'talent:read',
        'talent:search',
        'task:read',
        'task:write',
        'team:manage',
        // ORG-UX-1 §4.2 (P1) — tenant:admin:user-manage removed.
        'tenant:user:read:assignable',
        'tenant:user:read:directory',
      ]);

      // sourcer — 14 scopes (intake-focused; NO :delete, NO submittal).
      // Adds talents, manages the pipeline-sourcing surface, reads
      // requisitions/companies/contacts to source against.
      await expectRoleScopes('sourcer', [
        'activity:create',
        'activity:read',
        'auth:session:read',
        'company:read',
        'company:search',
        'contact:create',
        'contact:read',
        'contact:search',
        'identity:resolve',
        'pipeline:add',
        'pipeline:change-status',
        'pipeline:read',
        'pipeline:resume:set', // ATS-QA-1 A4
        'pre_start_requirement:act',
        'pre_start_requirement:read',
        'requisition:read',
        'requisition:search',
        'saved-list:create',
        'saved-list:edit',
        'saved-list:read',
        'talent:create',
        'talent:read',
        'talent:search',
        'talent:source',
        'task:read',
        'task:write',
        'tenant:user:read:assignable',
        'tenant:user:read:directory',
      ]);

      // finance — 6 scopes (offer-approval surface; AUTHZ-1b KEY rename
      // from finance_hr; bundle preserved verbatim). Compensation field
      // visibility is D5 (field-masking) — the compensation fields don't
      // yet exist on the entities; D5 wires the mask matrix after they're
      // modeled.
      await expectRoleScopes('finance', [
        'activity:create',
        'activity:read',
        'auth:session:read',
        'compensation:view:margin:percent',
        'compensation:view:revenue',
        'requisition:read',
        'requisition:search',
        'submittal:approve',
        'talent:read',
        'tenant:user:read:directory',
      ]);

      // auditor — 5 scopes (Lead exact set; read-only audit-side surface).
      // Sees consent decision log, sessions, identity, activity log. The
      // operational reads (talent:read, requisition:read, etc.) are NOT
      // in the bundle — Auditor reads the audit trail and identity state,
      // not the operational data. report:read + audit-log:read deferred
      // to the Reporting/Audit DDR.
      await expectRoleScopes('auditor', [
        'activity:read',
        'auth:session:read',
        'consent:decision-log:read',
        'identity:tenant:read',
        'identity:user:read',
      ]);

      // recruiting_manager — 33 scopes (Recruiter's 31 + tenant:admin:
      // user-manage + AUTHZ-D4a's org:manage; NO requisition:assign,
      // NO company:assign — those are the AM's acts). RM manages PEOPLE
      // (user-manage + org:manage are the Axis-1 management operations);
      // team-tier visibility at D4b (NOT a see-all scope here).
      await expectRoleScopes('recruiting_manager', [
        'document_template:author', // ORG-UX-1 §4.1
        'activity:create',
        'activity:read',
        'activity:redact',
        'address:lookup',
        'attachment:create',
        'attachment:delete',
        'attachment:read',
        'auth:session:read',
        'calendar:event-create',
        'calendar:event-edit',
        'company:create',
        'company:edit',
        'company:read',
        'company:search',
        'compensation:edit:pay',
        'compensation:view:bill',
        'compensation:view:pay',
        'consent:decision-log:read',
        'consent:read',
        'consent:write',
        'contact:create',
        'contact:edit',
        'contact:read',
        'contact:search',
        'dashboard:read',
        'saved-list:create',
        'saved-list:edit',
        'saved-list:read',
        // TIP-E2E INC-3 (ARAMO-TIP-E2E-INC-3-v1.0-LOCKED §8) — screening scopes.
        'screening:confirm',
        'screening:create',
        'screening:edit',
        'screening:read',
        'screening:transcript:read',
        'selection:outreach',
        'selection:read',
        'selection:write',
        'examination:create',
        'examination:read',
        'import:read',
        'org:manage',
        'pipeline:add',
        'pipeline:change-status',
        'pipeline:re-add', // Remediation v1.0 R3 (DEF-15(b))
        'pipeline:read',
        'pipeline:resume:set', // ATS-QA-1 A4
        'pre_start_requirement:act',
        'pre_start_requirement:read',
        'pre_start_requirement:waive_advisory',
        'report:read',
        'requisition:create',
        'requisition:edit',
        'requisition:edit:status',
        'requisition:profile:edit',
        'requisition:profile:generate',
        'requisition:read',
        'requisition:search',
        'submittal:approve',
        'submittal:create',
        'talent:create',
        'talent:edit',
        'talent:read',
        'talent:search',
        'task:read',
        'task:write',
        // ORG-UX-1 §4.2 (P1) — tenant:admin:user-manage removed.
        'tenant:user:read:assignable',
        'tenant:user:read:directory',
      ]);

      // delivery_manager — 12 scopes (the fulfillment quality gate:
      // read + submittal:approve + activity:create). NO requisition:
      // read:all — team-oversight visibility comes from D4b, NOT a
      // see-all scope (AUTHZ-1b §2 ruling).
      await expectRoleScopes('delivery_manager', [
        'activity:create',
        'activity:read',
        'attachment:read',
        'auth:session:read',
        'company:read',
        'company:search',
        'compensation:view:bill',
        'compensation:view:margin:percent',
        'compensation:view:revenue',
        'compensation:view:spread:amount',
        'compensation:view:spread:percent',
        'consent:read',
        'contact:read',
        'contact:search',
        'dashboard:read',
        'saved-list:create',
        'saved-list:edit',
        'saved-list:read',
        'selection:read',
        'examination:read',
        'import:read',
        'pipeline:read',
        'pre_start_requirement:act',
        'pre_start_requirement:read',
        'pre_start_requirement:waive_advisory',
        'report:read',
        'requisition:edit:status',
        'requisition:read',
        'requisition:search',
        'requisition:view:financials',
        'submittal:approve',
        'talent:read',
        'task:read',
        'task:write',
        'tenant:user:read:assignable',
        'tenant:user:read:directory',
      ]);

      // lead_recruiter — 31 scopes (= Recruiter verbatim). Lead-ness is
      // purely team-tier visibility via D4b (Axis-1 mid-tier); no
      // operational delta from Recruiter (AUTHZ-1b §2 ruling).
      await expectRoleScopes('lead_recruiter', [
        'document_template:author', // ORG-UX-1 §4.1
        'activity:create',
        'activity:read',
        'activity:redact',
        'address:lookup',
        'attachment:create',
        'attachment:delete',
        'attachment:read',
        'auth:session:read',
        'calendar:event-create',
        'calendar:event-edit',
        'company:create',
        'company:edit',
        'company:read',
        'company:search',
        'compensation:edit:pay',
        'compensation:view:bill',
        'compensation:view:pay',
        'consent:decision-log:read',
        'consent:read',
        'consent:write',
        'contact:create',
        'contact:edit',
        'contact:read',
        'contact:search',
        'dashboard:read',
        'saved-list:create',
        'saved-list:edit',
        'saved-list:read',
        // TIP-E2E INC-3 (ARAMO-TIP-E2E-INC-3-v1.0-LOCKED §8) — screening scopes.
        'screening:confirm',
        'screening:create',
        'screening:edit',
        'screening:read',
        'screening:transcript:read',
        'selection:outreach',
        'selection:read',
        'selection:write',
        'examination:create',
        'examination:read',
        'import:read',
        'pipeline:add',
        'pipeline:change-status',
        'pipeline:re-add', // Remediation v1.0 R3 (DEF-15(b))
        'pipeline:read',
        'pipeline:resume:set', // ATS-QA-1 A4
        'pre_start_requirement:act',
        'pre_start_requirement:read',
        'report:read',
        'requisition:create',
        'requisition:edit',
        'requisition:edit:status',
        'requisition:profile:edit',
        'requisition:profile:generate',
        'requisition:read',
        'requisition:search',
        'submittal:approve',
        'submittal:create',
        'talent:create',
        'talent:edit',
        'talent:read',
        'talent:search',
        'task:read',
        'task:write',
        'tenant:user:read:assignable',
        'tenant:user:read:directory',
      ]);

      // back_office — 12 scopes (operational-read + activity entry).
      // The onboarding:* / timesheet:* / compliance:* CAPABILITY scopes
      // the role ultimately needs DO NOT EXIST yet — gap-and-noted to
      // a future Onboarding/Operations DDR (AUTHZ-1b §2 ruling).
      await expectRoleScopes('back_office', [
        'activity:create',
        'activity:read',
        'attachment:read',
        'auth:session:read',
        'company:read',
        'company:search',
        'compensation:edit:pay',
        'compensation:view:pay',
        'consent:decision-log:read',
        'consent:read',
        'contact:read',
        'contact:search',
        'dashboard:read',
        'saved-list:create',
        'saved-list:edit',
        'saved-list:read',
        'selection:read',
        'examination:read',
        'import:read',
        'pipeline:read',
        'report:read',
        'requisition:read',
        'requisition:search',
        'talent:read',
        'task:read',
        'task:write',
        'tenant:user:read:assignable',
        'tenant:user:read:directory',
      ]);
    });

    // -----------------------------------------------------------------
    // AUTHZ-1 — multi-role union (DDR D7 mechanism proof)
    // -----------------------------------------------------------------

    it('AUTHZ-1 — a user holding two roles in a tenant gets the DEDUPED union of both scope bundles', async () => {
      // The catalog mechanism MUST support multiple roles on one
      // membership (the 12-role catalog assumes this — a user may be
      // both Finance and Auditor, for example). The junction table
      // UserTenantMembershipRole carries the assignments;
      // RoleRepository.findScopeKeysForUserInTenant walks the role
      // graph and DEDUPES the scope keys across all assignments.
      //
      // Setup: a fresh user with one membership in the seed tenant,
      // holding BOTH finance (6 scopes) and auditor (5 scopes). Their
      // scope sets overlap on {auth:session:read, activity:read}, so
      // the deduped union is 6 + 5 - 2 = 9 unique scopes. (AUTHZ-1b
      // fixture swap from the retired coordinator+interviewer pair.)
      const userId = '01900000-0000-7000-8000-0000000000a1';
      const membershipId = '01900000-0000-7000-8000-0000000000a2';
      const financeAssignId = '01900000-0000-7000-8000-0000000000a3';
      const auditorAssignId = '01900000-0000-7000-8000-0000000000a4';

      await prisma.user.upsert({
        where: { id: userId },
        update: {},
        create: {
          id: userId,
          email: 'authz1-multirole@aramo.dev',
          display_name: 'AUTHZ-1 multirole',
          is_active: true,
          // IC-1 PR-3: born OWNED by the membership tenant below.
          tenant_id: SEED_IDS.tenant,
        },
      });
      await prisma.userTenantMembership.upsert({
        where: { user_id_tenant_id: { user_id: userId, tenant_id: SEED_IDS.tenant } },
        update: {},
        create: {
          id: membershipId,
          user_id: userId,
          tenant_id: SEED_IDS.tenant,
          is_active: true,
        },
      });
      await prisma.userTenantMembershipRole.upsert({
        where: {
          membership_id_role_id: {
            membership_id: membershipId,
            role_id: SEED_IDS.roles.finance,
          },
        },
        update: {},
        create: {
          id: financeAssignId,
          membership_id: membershipId,
          role_id: SEED_IDS.roles.finance,
        },
      });
      await prisma.userTenantMembershipRole.upsert({
        where: {
          membership_id_role_id: {
            membership_id: membershipId,
            role_id: SEED_IDS.roles.auditor,
          },
        },
        update: {},
        create: {
          id: auditorAssignId,
          membership_id: membershipId,
          role_id: SEED_IDS.roles.auditor,
        },
      });

      const scopes = await roleSvc.getScopesByUserAndTenant({
        user_id: userId,
        tenant_id: SEED_IDS.tenant,
      });
      expect([...scopes].sort()).toEqual([
        // HK-INTEGRATION-SPEC-COMP-STALE reconciliation — finance ∪ auditor deduped union: 12 scopes
        // (verbatim testcontainer truth; reconciles to roleScope.count=443).
        'activity:create',
        'activity:read',
        'auth:session:read',
        'compensation:view:margin:percent',
        'compensation:view:revenue',
        'consent:decision-log:read',
        'identity:tenant:read',
        'identity:user:read',
        'requisition:read',
        'requisition:search',
        'submittal:approve',
        'talent:read',
        // §5 Auth-Hardening D4b — finance reads the requisition/talent lists →
        // gains the name-resolver scope (NOT assignable; finance doesn't assign).
        'tenant:user:read:directory',
      ]);
    });

    // -----------------------------------------------------------------
    // Test 19 — ExternalIdentity unique constraint
    // -----------------------------------------------------------------

    it('test 19 — duplicate (provider, provider_subject) raises a unique-constraint error', async () => {
      const dupUserId = '01900000-0000-7000-8000-0000000000d1';
      // Pre-create a User so the second ExternalIdentity insert hits the
      // ExternalIdentity unique check, not a FK violation.
      await prisma.user.create({
        data: {
          id: dupUserId,
          email: 'dup-test-user@aramo.dev',
          display_name: 'dup test',
          is_active: true,
          // IC-1 PR-3: NOT NULL owner (this fixture has no membership — the DB
          // enforces at MOST one; at LEAST one is the writers' job, not the DB's).
          tenant_id: SEED_IDS.tenant,
        },
      });

      const provider = 'cognito';
      const sub = 'dup-cognito-sub';
      await prisma.externalIdentity.create({
        data: {
          id: uuidv7(),
          provider,
          provider_subject: sub,
          user_id: dupUserId,
          email_snapshot: 'dup@aramo.dev',
        },
      });

      await expect(
        prisma.externalIdentity.create({
          data: {
            id: uuidv7(),
            provider,
            provider_subject: sub, // same pair → unique violation
            user_id: dupUserId,
            email_snapshot: 'dup@aramo.dev',
          },
        }),
      ).rejects.toThrow();
    });

    // -----------------------------------------------------------------
    // Test 19b — linkExternalIdentity: link a sub to a PRE-EXISTING user,
    // idempotent on the unique key, and the login resolve-by-sub path then
    // finds the user (the AUTH-HARD / M7 primitive).
    // -----------------------------------------------------------------

    it('test 19b — linkExternalIdentity attaches a sub to an existing user, idempotently', async () => {
      const repo = new IdentityRepository(prisma);
      const userId = '01900000-0000-7000-8000-0000000000d2';
      await prisma.user.create({
        data: {
          id: userId,
          email: 'link-test-user@aramo.dev',
          display_name: 'link test',
          is_active: true,
          tenant_id: SEED_IDS.tenant,
        },
      });

      const provider = 'cognito';
      const sub = 'link-cognito-sub-19b';

      // No pre-existing link.
      expect(
        await repo.findExternalIdentity({ provider, provider_subject: sub }),
      ).toBeNull();

      const created = await repo.linkExternalIdentity({
        provider,
        provider_subject: sub,
        user_id: userId,
        email_snapshot: 'link-test-user@aramo.dev',
      });
      expect(created).toMatchObject({
        provider,
        provider_subject: sub,
        user_id: userId,
        email_snapshot: 'link-test-user@aramo.dev',
      });

      // Re-run is a no-op on the unique key — same row id, exactly one row,
      // and the existing user_id/email_snapshot are NOT rewritten.
      const again = await repo.linkExternalIdentity({
        provider,
        provider_subject: sub,
        user_id: userId,
        email_snapshot: 'ignored-on-noop@aramo.dev',
      });
      expect(again.id).toBe(created.id);
      expect(again.email_snapshot).toBe('link-test-user@aramo.dev');
      const count = await prisma.externalIdentity.count({
        where: { provider, provider_subject: sub },
      });
      expect(count).toBe(1);

      // The login resolve-by-sub path now hydrates the linked user.
      const resolved = await repo.findUserByExternalIdentity({
        provider,
        provider_subject: sub,
      });
      expect(resolved?.id).toBe(userId);
    });

    // -----------------------------------------------------------------
    // Audit-writer guardrails (closed-set enforcement)
    // -----------------------------------------------------------------

    it('audit writer rejects event_type values outside the §6 closed set', async () => {
      await expect(
        auditRepo.writeEvent({
          tenant_id: null,
          actor_id: SEED_IDS.service_account_system,
          actor_type: 'system',
          event_type: 'identity.not_a_real_event' as EventType,
          subject_id: SEED_IDS.user_admin,
          event_payload: {},
        }),
      ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    });

    it('audit writer enforces §6 event_type → index-category mapping', async () => {
      // Tenant-scoped event with tenant_id null → reject.
      await expect(
        auditRepo.writeEvent({
          tenant_id: null,
          actor_id: SEED_IDS.service_account_system,
          actor_type: 'system',
          event_type: 'identity.tenant.created',
          subject_id: SEED_IDS.tenant,
          event_payload: {},
        }),
      ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

      // Global event with tenant_id set → reject.
      await expect(
        auditRepo.writeEvent({
          tenant_id: SEED_IDS.tenant,
          actor_id: SEED_IDS.service_account_system,
          actor_type: 'system',
          event_type: 'identity.user.created',
          subject_id: SEED_IDS.user_admin,
          event_payload: {},
        }),
      ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    });

    it('TENANT_SCOPED_EVENT_TYPES set matches directive §6 mapping exactly', () => {
      // Updated by PR-8.0a-Reground §6 amendment: 4 session.* event_types
      // added to the tenant-scoped set (prereq's 2 entries + 4 new = 6).
      // AUTHZ-2: +2 invitation.* events (6 -> 8).
      // AUTHZ-D4a: +9 team-model events (all tenant-scoped — they carry the
      // tenant_id the substrate write happened in). 8 -> 17.
      // Settings S2: +1 tenant_setting.updated (17 -> 18).
      // Settings S3a: +1 tenant_user.disabled (18 -> 19).
      // Settings S3b: +2 tenant_user.role_assigned + tenant_user.role_removed (19 -> 21).
      // Settings D3: +1 tenant_profile.updated (21 -> 22).
      // Settings D4: +3 site.created + site.deactivated + site.updated (22 -> 25).
      // Domain-Enforcement P2b: +2 domain.verification.requested + domain.verified (25 -> 27).
      // TEMPLATE-SYNC-1 S-13: +2 document_template.draft_from_master + master_version_kept.
      expect([...TENANT_SCOPED_EVENT_TYPES].sort()).toEqual([
        // ROLES-1 PR-2 §5.3 — the reconciliation migration's grant / removal rows.
        'ROLES1_RECONCILE_GRANT',
        'ROLES1_RECONCILE_REVOKE',
        // CONTACTS-1 SD-11 — contact soft delete / restore.
        'identity.contact.deleted',
        'identity.contact.restored',
        // DOC-TEMPLATE-ADMIN-RTR-1 A1 §1 — template draft discard audit.
        // ORG-UX-1 §5.4 — template governance events (sorted around draft_discarded).
        'identity.document_template.adopted',
        'identity.document_template.created',
        'identity.document_template.draft_discarded',
        // TEMPLATE-SYNC-1 S-13 — a company starts a draft from Aramo's new version / keeps its own.
        'identity.document_template.draft_from_master',
        // TEMPLATE-PRODUCT-1 §7.3 — fixed-form Hide / Show.
        'identity.document_template.fixed_form_hidden',
        'identity.document_template.fixed_form_shown',
        'identity.document_template.master_version_kept',
        'identity.document_template.selection_cleared',
        'identity.document_template.selection_set',
        'identity.document_template.version_activated',
        // Domain-Enforcement P3 — claim / exception / delegation events (sorted).
        'identity.domain.claim.authoritative',
        'identity.domain.claim.lapsed',
        'identity.domain.claim.provisional',
        'identity.domain.claim.released',
        'identity.domain.exception.granted',
        'identity.domain.exception.revoked',
        'identity.domain.verification.delegation.issued',
        'identity.domain.verification.delegation.revoked',
        'identity.domain.verification.delegation.used',
        'identity.domain.verification.requested',
        'identity.domain.verified',
        'identity.invitation.accepted',
        'identity.invitation.created',
        // IC-1 PR-1 — cross-tenant invitation refusal (scoped to the attempted tenant).
        // NOTE: PR-1's Gate-5 run covered 4 identity real-Postgres specs, not this
        // root-wide exact-set assertion; the gap surfaced in PR-2's full-matrix run
        // and is reconciled here (test-only; the registry itself is unchanged).
        'identity.invitation.rejected_cross_tenant',
        'identity.management_edge.cleared',
        'identity.management_edge.set',
        'identity.membership.created',
        // Phase 3 R-3 — the organization Microsoft 365 connection.
        'identity.org_microsoft.connected',
        'identity.org_microsoft.disconnected',
        'identity.org_microsoft.products_updated',
        'identity.org_microsoft.site_granted',
        'identity.org_microsoft.site_revoked',
        // Sign Personal (Free) Launch v1.1 — signup + risk-state events (sorted; invite.issued is global).
        'identity.personal.risk.closed',
        'identity.personal.risk.phone_verified',
        'identity.personal.risk.reinstated',
        'identity.personal.risk.restricted',
        'identity.personal.risk.review_cleared',
        'identity.personal.risk.review_flagged',
        'identity.personal.risk.send_location_signal',
        'identity.personal.risk.step_up_required',
        'identity.personal.signup.lapsed',
        'identity.personal.signup.provisioned',
        'identity.session.issued',
        'identity.session.refreshed',
        'identity.session.reuse_detected',
        'identity.session.revoked',
        // Sign Feature-Parity §1.21 — custom Sign role events.
        'identity.sign_custom_role.assigned',
        'identity.sign_custom_role.created',
        'identity.sign_custom_role.deleted',
        'identity.sign_custom_role.unassigned',
        'identity.sign_custom_role.updated',
        'identity.site.created',
        'identity.site.deactivated',
        'identity.site.updated',
        'identity.team.client_ownership.added',
        'identity.team.client_ownership.removed',
        'identity.team.created',
        'identity.team.membership.added',
        'identity.team.membership.removed',
        'identity.tenant.created',
        // SUBDOMAIN-1 S-2 — an organization's Aramo address set.
        'identity.tenant.subdomain.set',
        'identity.tenant_profile.updated',
        'identity.tenant_setting.updated',
        'identity.tenant_user.disabled',
        // ORG-UX-1 §8.3 (G9) — Users & invitations actions.
        'identity.tenant_user.email_changed',
        // IC-3 PR-7 — tenant-user ENABLE event (identity + IdP confirmed).
        'identity.tenant_user.enabled',
        'identity.tenant_user.invitation_resent',
        'identity.tenant_user.invitation_revoked',
        // M-A8 §2.3 — Remove Sign access.
        'identity.tenant_user.product_access_removed',
        'identity.tenant_user.role_assigned',
        'identity.tenant_user.role_removed',
        'identity.user_client_assignment.created',
        'identity.user_client_assignment.removed',
        // Platform-Console Increment-2 PR-1 — 9 tenant-lifecycle events (sorted).
        'tenant.activated',
        'tenant.closed',
        'tenant.lifecycle_transition_rejected',
        'tenant.offboarding_started',
        'tenant.owner_invite.accepted',
        'tenant.owner_invite.sent',
        'tenant.provisioned',
        'tenant.reactivated',
        'tenant.suspended',
      ]);
    });
  },
);

interface PrismaModelLike {
  count(): Promise<number>;
}

async function collectCounts(p: PrismaService): Promise<Record<string, number>> {
  // Snapshot the row counts for every model the seed touches; the
  // seed must produce the same counts on every re-run.
  const sources: [string, PrismaModelLike][] = [
    ['tenant', p.tenant],
    ['user', p.user],
    ['service_account', p.serviceAccount],
    ['membership', p.userTenantMembership],
    ['membership_role', p.userTenantMembershipRole],
    ['role', p.role],
    ['scope', p.scope],
    ['role_scope', p.roleScope],
    ['external_identity', p.externalIdentity],
    ['audit', p.identityAuditEvent],
  ];
  const out: Record<string, number> = {};
  for (const [name, model] of sources) {
    out[name] = await model.count();
  }
  return out;
}

// Naive DDL splitter — sufficient for the Prisma-generated migration file
// (semicolon-terminated statements, no PL/pgSQL functions in identity).
// Mirrors the helper in libs/consent/src/tests/consent.integration.spec.ts.
function splitDdl(sql: string): string[] {
  // Strip line comments
  const noLineComments = sql.replace(/--[^\n]*$/gm, '');
  // Split on semicolon at end-of-statement boundaries
  return noLineComments.split(/;\s*\n/);
}

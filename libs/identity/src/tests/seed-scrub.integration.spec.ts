import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import {
  ARAMO_POSTGRES_TEST_IMAGE, AUTH_STORAGE_SIGN_IN_LINKS_MIGRATION, resolveIdentityMigrations } from '@aramo/common';

import { PrismaService } from '../lib/prisma/prisma.service.js';
import {
  runIdentitySeed,
  SEED_IDS,
  SEED_ADMIN_EMAIL,
  SEED_TENANT_NAME,
  SEED_COGNITO_SUB,
} from '../../prisma/seed.js';
import {
  runAstreSeed,
  ASTRE_SEED_IDS,
  ASTRE_OWNER_EMAIL,
  ASTRE_TENANT_NAME,
} from '../../prisma/seed-astre.js';

// Single-Box Directive 3 §F — the dev-fixtures scrub.
//
// runIdentitySeed gained an `includeDevFixtures` flag (default TRUE — every
// existing caller is byte-for-byte unchanged). The Astre box seed passes
// FALSE so the first prod DB is `catalog + Astre + owner` ONLY — clean from
// creation, never seeded-then-scrubbed.
//
// What this spec proves against a REAL fresh Postgres 17, in order on one DB:
//   1. runAstreSeed (which calls runIdentitySeed with the flag FALSE) produces
//      the full catalog + the Astre tenant + the owner ONLY — NO Aramo Dev
//      Tenant, NO admin@aramo.dev, NO admin membership / role / identity.
//   2. runAstreSeed is idempotent (re-run → identical row counts).
//   3. The DEV path (flag default TRUE) then ADDS the dev fixtures on top while
//      leaving the catalog BYTE-IDENTICAL — proving the flag gates ONLY the
//      fixtures and never touches the catalog (the careful-review invariant).

// PR-1.5 Workstream C — the identity migration set now comes from the single
// shared ordered helper (@aramo/common). This site applied the FULL 11-migration
// identity set, so it retrofits cleanly. The helper carries the whole set
// (invitation/invite_status, identity_provider, lifecycle_status included), so
// the historical curated-list bitrot this spec fought (missing invite_status /
// identity_provider columns → seed throws) can no longer recur: adding a column
// migration is a one-line edit in the helper and every consumer inherits it.
const REPO_ROOT = resolve(__dirname, '../../../..');
// D-7(b) S4b part 2 — the sign-in link tables are auth-service's (auth_storage): the move migration runs after the
// identity set, so the dev fixture's link lands there (the seed writes it only where the table exists).
const MIGRATION_SQL_PATHS = [...resolveIdentityMigrations(REPO_ROOT), resolve(REPO_ROOT, AUTH_STORAGE_SIGN_IN_LINKS_MIGRATION)];

// The locked catalog shape (92 scopes / 14 roles / 478 grants). D-SEED-SCOPES-1
// added the 3 Portal P3a portal-role scopes (portal:{verification:read,
// dispute:read,dispute:write}) that were declared + granted but never CREATED —
// +3 scopes (89→92) and +3 portal-role grants (475→478). These are the numbers
// the scrub must keep byte-identical.
const CATALOG_ROLE_COUNT = 25; // CCP-A1-A2 +1 scope / +2 grants → 25 / 207 / 989: roles unchanged. // CCP-A1-A1 +1 scope / +3 grants → 25 / 206 / 987: roles unchanged. // CCP A1 +6 roles / +15 scopes / +45 grants → 25 / 205 / 984 (6 platform-tier commercial roles, 0x2c0..0x2c5) → 19+6=25. // ROLES-1 PR-2: count unchanged (row 0010 renamed ats_admin, row 02b0 renamed tenant_admin; org_admin gone, sign_owner seeded inactive). // IC-3 PR-7 +1 org_admin (product-neutral organization administrator, 0x2b0) → 18+1=19. // PX-V1 PX-3 +4 E-Sign product roles (sign_owner/admin/sender/viewer, 0x2a0+) → 14+4=18.
// Track 3 / E2: +7 pre_start_requirement scopes → re-derived actual 100 (the prior
// literal 92 was pre-existingly understated by 1: platform:tenant:lifecycle:manage
// was added to SEED_IDS.scopes after this constant was last reconciled — F-2, not
// reconciled here). +23 pre_start_requirement RoleScope rows.
// Track 3 / E2 v1.2.2: +1 pre_start_requirement:reopen (zero-grant) → 101.
const CATALOG_SCOPE_COUNT = 208; // Phase 3 R-1 +1 scope / +2 grants → 25 / 208 / 991 (tenant:admin:integrations, 0x337 × tenant_owner/tenant_admin, md5 org-ms-1 ids) → 207+1=208. // CCP-A1-A2 +1 scope / +2 grants → 25 / 207 / 989 (platform:payment:request, 0x336) → 206+1=207. // CCP-A1-A1 +1 scope / +3 grants → 25 / 206 / 987 (platform:billing:amount:read, 0x335) → 205+1=206. // CCP A1 +6 roles / +15 scopes / +45 grants → 25 / 205 / 984 (15 platform:* commercial scopes, 0x326..0x334) → 190+15=205. // ATI-SEP-1 A2 A-c (P1) +2 platform:matching_policy:{read,write} → 188+2=190. // ORG-UX-1 +1 document_template:author (scope-node 0x1d9) → 187+1=188. // Remediation v1.0 R3 +1 pipeline:re-add → 186+1=187. // DOC-TEMPLATE-LIB-1 T-5 −2 (sign:template:{use,manage} removed) → 188−2=186. // DOC-TEMPLATE-LIB-1 T-2 +2 platform:document_template:{read,manage} → 186+2=188. // Sign S-1 +10 Sign permission-contract scopes → 176+10=186. // TIP-E2E INC-3 A1 +1 screening:transcript:read → 175+1=176. // TIP-E2E INC-3 +4 screening:{read,create,edit,confirm} (scope-nodes 0x1405..0x1408) → 171+4=175. // TIP-E2E INC-1a +1 examination:create (scope-node 0x1404; recruiter-gated examine mint) → 170+1=171. // M365-SCHED-1 A1 +3 communication:meeting:{read,edit,cancel} (0x..ea-ec) → 167+3=170. // CRM-1 (SavedList activation) +4 saved-list:{read,create,edit,delete} (scope-ids 0x1400+) → 163+4=167. // R-SYNC union: D-EMAIL-TPL-1 (ET-4) +2 communication:template:{read,manage} (scope-ids 0x1105/0x1106) + PX-V1 PX-3 +3 sign:envelope:{create,send,read} (E-Sign sender scopes, 0x1e0+) → 158+3+2=163. // CSP PR-2 +3 client-submittal-policy:{read,write,override} (GRANTED tenant_admin+tenant_owner, range 0x1330+/0x1340+) → 155+3=158. DOC-3 +1 document:execute (E-Sign request/send, dedicated DOCUMENTS_DOC3_SEED_BUNDLES 0x1320+) → 154+1=155. // DOC-2 +4 (document_template:{read,manage}, document_requirement:{read,manage}); rename document_type:manage→document:manage is count-neutral → 150+4=154. // DOC-1a +3 document scopes (document:read, document:create, document_type:manage→document:manage) → 147+3=150. // TI-1D-D +1 pipeline:resume:set (dedicated Requisition-context resume-select mutation scope) → 146+1=147. SKILL-TAX-1F-A +2 platform:skill:{read,manage} → 144+2=146. // talent:edit:contact +1 (owner/admin contact-anchor edit, range 0x1110+) → 143+1=144. WL-B2 +1 address:lookup (dedicated address-lookup scope, GRANTED to the company:create ∪ requisition:create/:edit union, range 0x1100+) → 142+1=143. COMM PART A +1 engagement:policy:override (GRANTED tenant_admin+tenant_owner, range 0xf40+) → 141+1=142. COMM-C2B +2 communication:email:send + communication:meeting:create (GRANTED recruiter/AM/tenant_admin/tenant_owner) → 139+2=141. COMM-C3 +2 engagement:policy:{read,write} (GRANTED tenant_admin+tenant_owner) → 137+2=139. L5-P6 +1 pre_start_requirement:verify (zero-grant, catalog-only) → 136+1=137. L6-0 −2 assignment:create + assignment:update (grounded-dead ACTIVE_RESERVED removed) → 138−2=136. L4/P5 +2 offer:read + offer:read:financial (GRANTED recruiter/AM/tenant_admin/tenant_owner) → 136+2=138. L2-I (D1) +1 integration:pipeline-mapping:write (GRANTED tenant_admin+tenant_owner) → 135+1=136. L2-F2 +2 client-selection:interview:{schedule,transition} (GRANTED, same 4 roles) → 133+2=135. L2-F1 +3 client-selection:create/read/transition (GRANTED to the ATS delivery matrix — recruiter/AM/tenant_admin/tenant_owner) // L2-C +1 pipeline:complete (CATALOG-ONLY, no grant). HYG-1 was 129: // HYG-1 (2026-08-28) −3 dead orphan scopes (pipeline:remove, pipeline:add-activity, submittal-policy:write) → 132−3=129. Prior additive tally: +1 Slice#3 assignment:extend; +5 Track3/E1-b placement; +1 Track3/E4 placement:replace; +4 Track4/T4-D assignment; +2 Track5/T5-P1 assignment:commercials; +2 Track8/T8-P2 requisition:import; +2 Track7/T7-P1 placement:permanent; +1 Track7/T7-P2 placement:remedy:resolve; +1 Track7/T7-P3 placement:permanent:terms:write; +2 Track8/T8-CONNECTOR-A integration; +1 L8-B1 submittal-policy:write; +1 Approval requisition:approve; +1 L1-A requisition:create:establish (CATALOG-ONLY, no grant); +4 COMM-B2 communication:{read,voice:call,disposition:write,notes:write}
// Re-derived actual 505 (prior literal 478 was pre-existingly understated by 4;
// actual pre-change 482 + 23 pre_start_requirement grants = 505 — F-2).
// v1.2.2 reopen adds ZERO RoleScope rows (§13c-1) — UNCHANGED at 505.
// Track 4 / T4-D: +13 assignment role-matrix grants (read×4 + create/update/end×3) → 526→539.
const CATALOG_ROLE_SCOPE_COUNT = 991; // Phase 3 R-1 +1 scope / +2 grants → 25 / 208 / 991 (tenant:admin:integrations × tenant_owner/tenant_admin, md5 org-ms-1 ids) → 989+2=991. // CCP-A1-A2 +1 scope / +2 grants → 25 / 207 / 989 (platform:payment:request × commercial_ops/finance_admin, md5 ccp-a1a2 ids) → 987+2=989. // CCP-A1-A1 +1 scope / +3 grants → 25 / 206 / 987 (platform:billing:amount:read × platform_owner/finance_admin/read_only_auditor, md5 ccp-a1a1 ids) → 984+3=987. // CCP A1 +6 roles / +15 scopes / +45 grants → 25 / 205 / 984 (39 commercial + 6 × platform:tenant:read, CCP_PLATFORM_ROLE_SEED_BUNDLES, md5 ccp-a1 ids) → 939+45=984. // ATI-SEP-1 A2 A-c (P1) +2 grants (super_admin × platform:matching_policy:{read,write}, RoleScope 0x314/0x315) → 937+2=939. // ATS-QA-1 A4 +3 pipeline:resume:set (lead_recruiter, recruiting_manager, sourcer) → 937. // ORG-UX-1 +5 document_template:author −2 tenant:admin:user-manage (account_manager, recruiting_manager) → 934. // Remediation v1.0 R3 +5 pipeline:re-add grants (4 bundle + tenant_admin derived) → 926+5=931. // DOC-TEMPLATE-LIB-1 T-5: −3 (sign_admin × sign:template:{use,manage} + sign_sender × sign:template:use) → 929−3=926. // ROLES-1 PR-3: −13 (the retired sign_owner: 3 sender + 10 contract grants no longer seeded; its row stays, inactive) → 942−13=929. // DOC-TEMPLATE-LIB-1 T-4 (§6.3): −1 (ats_admin × document_template:manage retired) +2 (sign_admin, sign_sender × document_template:read) → 941−1+2=942. // ROLES-1 PR-2 (§3.2): −6 ats_admin org-wide scopes (D-2) +11 tenant_owner Sign owner set (billing incl., sign:template:* excluded) +148 tenant_admin (140 ats_admin + 10 Sign admin − 2 baseline already in its org set) → 788−6+11+148=941. // DOC-TEMPLATE-LIB-1 T-2 +2 grants (super_admin × platform:document_template:{read,manage}, RoleScope 0x312/0x313) → 786+2=788. // Sign S-1 +23 Sign role-contract grants (range 0x1720+) → 763+23=786. // TIP-E2E INC-3 A1 +3 grants (screening:transcript:read, range 0x1710+) → 760+3=763. // TIP-E2E INC-3 +12 grants (screening:{read,create,edit,confirm} × recruiter/lead_recruiter/recruiting_manager, RoleScope range 0x1700..0x170b) → 748+12=760. // IC-3 PR-7 +8 grants (org_admin × ORG_ADMIN_SCOPE_KEYS, range 0x1600+) → 740+8=748. // TIP-E2E INC-1a +6 grants (examination:create × tenant_owner/tenant_admin/account_manager/recruiting_manager/recruiter/lead_recruiter [6, RoleScope range 0x1410+]; super_admin is PLATFORM-tier — bound only to the platform:* namespace — so it does NOT receive the tenant ATS scope examination:create. PG-verified 740 via seed-scrub; the earlier +7/741 estimate wrongly assumed an all-scopes super_admin) → 734+6=740. // M365-SCHED-1 A1 +12 grants (communication:meeting:{read,edit,cancel} × recruiter/AM/tenant_admin/tenant_owner) → 722+12=734. // CRM-1 (SavedList activation) +29 grants (saved-list:{read,create,edit} × 9 operational roles [27] + saved-list:delete × tenant_admin/tenant_owner [2], range 0x1370+) → 693+29=722. // R-SYNC union: D-EMAIL-TPL-1 (ET-4) +6 grants (communication:template:read×4 + :manage×2, EMAIL_TEMPLATE_SEED_BUNDLES relocated 0x1360+) + PX-V1 PX-3 +10 grants (sign:envelope:{create,send,read}×owner/admin/sender [9] + :read×viewer [1], ESIGN_SENDER_SEED_BUNDLES 0x1350+) → 677+10+6=693. // CSP PR-2 +6 grants (client-submittal-policy:{read,write} × tenant_admin/tenant_owner [4] + :override × tenant_admin/tenant_owner [2], ranges 0x1330+/0x1340+) → 671+6=677. DOC-3 +4 grants (document:execute × recruiter/AM/tenant_admin/tenant_owner, DOCUMENTS_DOC3_SEED_BUNDLES 0x1320+) → 667+4=671. // DOC-2 +12 grants (document_template:read×4 + document_template:manage×2 + document_requirement:read×4 + document_requirement:manage×2, dedicated DOCUMENTS_DOC2_SEED_BUNDLES range 0x1310+); document_type:manage→document:manage rename is grant-neutral → 655+12=667. // DOC-1a +10 grants (document:read×4 + document:create×4 + document_type:manage→document:manage×2, dedicated DOCUMENTS_SEED_BUNDLES range 0x1300+) → 645+10=655. // TI-1D-D +4 grants (pipeline:resume:set × tenant_admin/tenant_owner/recruiter/account_manager, dedicated RESUME_SELECT_SEED_BUNDLES range 0x1200+) → 641+4=645. SKILL-TAX-1F-A +2 grants (super_admin × platform:skill:{read,manage}) → 639+2=641. // talent:edit:contact +2 grants (× tenant_admin/tenant_owner, range 0x1110+) → 637+2=639. WL-B2 +6 grants (address:lookup × tenant_admin/recruiter [ROLE_SCOPE_ASSIGNMENTS, 0x1100/0x1101] + tenant_owner/account_manager/recruiting_manager/lead_recruiter [ADDRESS_LOOKUP_SEED_BUNDLES, 0x1102+]) → 631+6=637. COMM PART A +2 grants (engagement:policy:override × tenant_admin/tenant_owner, range 0xf40+) → 629+2=631. COMM-C2B +8 grants (communication:email:send + communication:meeting:create × recruiter/AM/tenant_admin/tenant_owner, range 0xf30+) → 621+8=629. COMM-C3 +4 grants (engagement:policy:{read,write} × tenant_admin/tenant_owner, range 0xf20+) → 617+4=621. L6-0 −6 grants (assignment:create + assignment:update × account_manager/tenant_admin/tenant_owner removed) → 623−6=617. L4/P5 +8 grants (offer:read + offer:read:financial × recruiter/AM/tenant_admin/tenant_owner) → 615+8=623. L2-I (D1) +2 grants (integration:pipeline-mapping:write × tenant_admin/tenant_owner, range 0xf10+) → 613+2=615. L2-F2 (2026-08-29) +8 grants (client-selection:interview:{schedule,transition} × 4 roles, range 0x100c+) → 605+8=613. L2-F1 +12 grants (client-selection:create/read/transition × recruiter/AM/tenant_admin/tenant_owner, range 0x1000+) → 593+12=605. HYG-1 (2026-08-28) −12 grants (pipeline:remove ×2, pipeline:add-activity ×7, submittal-policy:write ×3) → 605−12=593. Prior additive tally: +3 Slice#3 assignment:extend (AM + tenant_admin + tenant_owner); +18 Track3/E1-b placement matrix; +3 Track3/E4 placement:replace; +13 Track4/T4-D assignment matrix; +6 Track5/T5-P1 assignment:commercials matrix; +7 Track8/T8-P2 requisition:import matrix; +7 Track7/T7-P1 placement:permanent matrix; +3 Track7/T7-P2 placement:remedy:resolve matrix; +3 Track7/T7-P3 placement:permanent:terms:write matrix; +4 Track8/T8-CONNECTOR-A integration matrix; +3 L8-B1 submittal-policy:write (AM + tenant_admin + tenant_owner); +3 Approval requisition:approve (AM + tenant_admin + tenant_owner); +16 COMM-B2 communication matrix (4 scopes × recruiter/AM/tenant_admin/tenant_owner)

// Naive DDL splitter — mirrors identity.integration.spec.ts.
function splitDdl(sql: string): string[] {
  return sql.replace(/--[^\n]*$/gm, '').split(/;\s*\n/);
}

// A content fingerprint of the catalog (NOT just counts): the exact role rows,
// scope rows, and the full set of (role, scope) grant pairs. If the scrub flag
// touched the catalog in any way, this deep-equals assertion fails.
async function catalogFingerprint(p: PrismaService): Promise<{
  roles: { key: string; description: string | null }[];
  scopes: { key: string; description: string | null }[];
  grants: string[];
  serviceAccounts: number;
}> {
  const roles = await p.role.findMany({
    select: { key: true, description: true },
    orderBy: { key: 'asc' },
  });
  const scopes = await p.scope.findMany({
    select: { key: true, description: true },
    orderBy: { key: 'asc' },
  });
  const grantRows = await p.roleScope.findMany({
    select: { role_id: true, scope_id: true },
  });
  const grants = grantRows
    .map((g) => `${g.role_id}:${g.scope_id}`)
    .sort((a, b) => a.localeCompare(b));
  const serviceAccounts = await p.serviceAccount.count();
  return { roles, scopes, grants, serviceAccounts };
}

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')(
  'Single-Box D3 §F — dev-fixtures scrub (real Postgres 17)',
  () => {
    let container: StartedPostgreSqlContainer;
    let prisma: PrismaService;

    beforeAll(async () => {
      container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
      const url = container.getConnectionUri();
      const setup = new PrismaService(url);
      await setup.$connect();
      await setup.$executeRawUnsafe('CREATE SCHEMA IF NOT EXISTS auth_storage');
      for (const sqlPath of MIGRATION_SQL_PATHS) {
        const sql = readFileSync(sqlPath, 'utf8');
        for (const stmt of splitDdl(sql)) {
          const trimmed = stmt.trim();
          if (trimmed.length === 0) continue;
          await setup.$executeRawUnsafe(trimmed);
        }
      }
      await setup.$disconnect();

      prisma = new PrismaService(url);
      await prisma.$connect();
    }, 120_000);

    afterAll(async () => {
      await prisma?.$disconnect();
      await container?.stop();
    });

    it('runAstreSeed (flag FALSE) produces catalog + Astre + owner ONLY — no dev fixtures', async () => {
      const { astre_tenant_id, owner_user_id } = await runAstreSeed(prisma);

      // --- The Astre tenant + owner exist ---
      const astre = await prisma.tenant.findUnique({
        where: { id: astre_tenant_id },
      });
      expect(astre?.name).toBe(ASTRE_TENANT_NAME);

      const owner = await prisma.user.findUnique({
        where: { id: owner_user_id },
      });
      expect(owner?.email).toBe(ASTRE_OWNER_EMAIL);
      // IC-1 PR-2 — the seeded Astre owner is born OWNED by the Astre tenant.
      expect(owner?.tenant_id).toBe(astre_tenant_id);

      // Owner is tenant_owner, with NO external identity (links on first login).
      const ownerRole = await prisma.userTenantMembershipRole.findUnique({
        where: { id: ASTRE_SEED_IDS.owner_membership_role },
      });
      expect(ownerRole?.role_id).toBe(SEED_IDS.roles.tenant_owner);
      // D-7(b) S4b part 2 — links live in auth_storage (absent from this identity-only database: the seed writes none).
      const ownerIdentities = (await prisma.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM auth_storage."ExternalIdentity" WHERE user_id = $1::uuid`, owner_user_id))[0]?.n ?? 0;
      expect(ownerIdentities).toBe(0);

      // --- The dev fixtures DO NOT exist (the scrub) ---
      expect(
        await prisma.tenant.findUnique({ where: { id: SEED_IDS.tenant } }),
      ).toBeNull();
      expect(
        await prisma.user.findUnique({ where: { id: SEED_IDS.user_admin } }),
      ).toBeNull();
      expect(
        await prisma.userTenantMembership.findUnique({
          where: { id: SEED_IDS.membership_admin },
        }),
      ).toBeNull();
      expect(
        (await prisma.$queryRawUnsafe<Array<{ id: string }>>(`SELECT id::text FROM auth_storage."ExternalIdentity" WHERE provider = 'cognito' AND provider_subject = $1`, SEED_COGNITO_SUB))[0] ?? null,
      ).toBeNull();
      // The four dev-fixture creation-audit rows are absent.
      for (const id of [
        SEED_IDS.audit_events.tenant_created,
        SEED_IDS.audit_events.user_created,
        SEED_IDS.audit_events.membership_created,
        SEED_IDS.audit_events.external_identity_linked,
      ]) {
        expect(
          await prisma.identityAuditEvent.findUnique({ where: { id } }),
        ).toBeNull();
      }

      // --- The catalog is fully present ---
      expect(await prisma.role.count()).toBe(CATALOG_ROLE_COUNT);
      expect(await prisma.scope.count()).toBe(CATALOG_SCOPE_COUNT);
      expect(await prisma.roleScope.count()).toBe(CATALOG_ROLE_SCOPE_COUNT);
      // 2 catalog ServiceAccounts: system-bootstrap + T8-CONNECTOR-A connector-execution.
      expect(await prisma.serviceAccount.count()).toBe(2);
      // The `Aramo Platform` sentinel tenant is catalog (not a dev fixture).
      expect(
        await prisma.tenant.findUnique({
          where: { id: SEED_IDS.platform_tenant },
        }),
      ).not.toBeNull();

      // catalog + Astre + owner ONLY: exactly 2 tenants (Astre + platform
      // sentinel) and exactly 1 user (the owner).
      expect(await prisma.tenant.count()).toBe(2);
      expect(await prisma.user.count()).toBe(1);
    });

    it('runAstreSeed is idempotent (re-run → identical state)', async () => {
      const before = await collectCounts(prisma);
      await runAstreSeed(prisma);
      const after = await collectCounts(prisma);
      expect(after).toEqual(before);
    });

    it('the dev path (flag default TRUE) adds the dev fixtures and leaves the catalog BYTE-IDENTICAL', async () => {
      const catalogBefore = await catalogFingerprint(prisma);

      // The default path — every existing caller. Adds the dev fixtures.
      await runIdentitySeed(prisma);

      // Dev fixtures are now present.
      const devTenant = await prisma.tenant.findUnique({
        where: { id: SEED_IDS.tenant },
      });
      expect(devTenant?.name).toBe(SEED_TENANT_NAME);
      const admin = await prisma.user.findUnique({
        where: { id: SEED_IDS.user_admin },
      });
      expect(admin?.email).toBe(SEED_ADMIN_EMAIL);
      expect(
        (await prisma.$queryRawUnsafe<Array<{ id: string }>>(`SELECT id::text FROM auth_storage."ExternalIdentity" WHERE provider = 'cognito' AND provider_subject = $1`, SEED_COGNITO_SUB))[0] ?? null,
      ).not.toBeNull();

      // ★ The catalog is byte-identical — the flag gated ONLY the fixtures.
      const catalogAfter = await catalogFingerprint(prisma);
      expect(catalogAfter).toEqual(catalogBefore);
      expect(catalogAfter.roles).toHaveLength(CATALOG_ROLE_COUNT);
      expect(catalogAfter.scopes).toHaveLength(CATALOG_SCOPE_COUNT);
      expect(catalogAfter.grants).toHaveLength(CATALOG_ROLE_SCOPE_COUNT);
    });
  },
);

interface ModelLike {
  count(): Promise<number>;
}

async function collectCounts(p: PrismaService): Promise<Record<string, number>> {
  const sources: [string, ModelLike][] = [
    ['tenant', p.tenant],
    ['user', p.user],
    ['service_account', p.serviceAccount],
    ['membership', p.userTenantMembership],
    ['membership_role', p.userTenantMembershipRole],
    ['role', p.role],
    ['scope', p.scope],
    ['role_scope', p.roleScope],
    ['external_identity', { count: async () => (await p.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM auth_storage."ExternalIdentity"`))[0]?.n ?? 0 }],
    ['audit', p.identityAuditEvent],
  ];
  const out: Record<string, number> = {};
  for (const [name, model] of sources) {
    out[name] = await model.count();
  }
  return out;
}

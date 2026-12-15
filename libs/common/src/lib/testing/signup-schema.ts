import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { ENTITLEMENT_PROVENANCE_MIGRATION } from './entitlement-migrations.js';
import { AUTH_STORAGE_SIGN_IN_LINKS_MIGRATION, resolveIdentityMigrations } from './identity-migrations.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED D-5 (a) — the ONE schema + seed the Sign signup
// integration specs boot (CLAUDE.md shared-helper law). The signup moved from platform-admin to org-service and
// its two gated DB specs (Business, Personal) moved with it; the operator's Personal console spec stayed in
// platform-admin. All three need exactly the same database, so the migration set and the role seed live here
// once instead of in three copies:
//   - the full identity set (resolveIdentityMigrations), statement by statement;
//   - the hand-listed early entitlement DDL plus the CCP-A7 provenance migration, statement by statement;
//   - the tenant_owner and tenant_admin roles (signup gives the owner tenant_owner, Business adds tenant_admin);
//   - the metering + subscription migrations the legal-acceptance store (with the in-app acceptance origin) and
//     the plan-version projection read, each applied whole-file.
// Driver-free: the caller passes how to run one statement and one whole file.

/** ROLES-1 — the role rows signup assigns (ids as seeded by the identity role catalog). */
export const SIGNUP_TEST_TENANT_OWNER_ROLE_ID = '01900000-0000-7000-8000-000000000014';
export const SIGNUP_TEST_TENANT_ADMIN_ROLE_ID = '01900000-0000-7000-8000-0000000002b0';

const ENTITLEMENT_DDL = [
  'CREATE SCHEMA IF NOT EXISTS entitlement',
  `CREATE TYPE entitlement."Capability" AS ENUM ('core', 'ats', 'portal', 'sourcing', 'sign')`,
  `CREATE TABLE IF NOT EXISTS entitlement."TenantEntitlement" (
     tenant_id uuid NOT NULL, capability entitlement."Capability" NOT NULL,
     granted_at timestamptz(6) NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id, capability))`,
];

const SUBSCRIPTION_MIGRATIONS: readonly string[] = [
  'libs/metering/prisma/migrations/20260601150000_init_metering_model/migration.sql',
  'libs/subscription/prisma/migrations/20261018120000_init_subscription_allowance/migration.sql',
  'libs/subscription/prisma/migrations/20261019100000_subscription_lifecycle_billing/migration.sql',
  'libs/subscription/prisma/migrations/20261019140000_sign_commercial_catalog_a1/migration.sql',
  'libs/subscription/prisma/migrations/20261020130300_sign_naming_keys/migration.sql',
  // CCP-A5 — the plan-version content projection reads PlanAllowanceWindow (created here).
  'libs/subscription/prisma/migrations/20261023100000_sign_personal_free/migration.sql',
  // The in-app legal acceptance origin: a signup completion from the Sign app records the acceptances' client
  // origin (subscription.LegalAcceptanceOrigin, LegalAcceptanceService.record).
  'libs/subscription/prisma/migrations/20261023120000_legal_acceptance_in_app/migration.sql',
  // CCP-A4 — the product dimension (the subscription Prisma client selects product_key).
  'libs/subscription/prisma/migrations/20261025140000_ccp_a4_product_dimension/migration.sql',
  // CCP-A5 — plan versions + the v1 backfill (the subscription Prisma client selects plan_version_id).
  'libs/subscription/prisma/migrations/20261025160000_ccp_a5_plan_version/migration.sql',
];

const splitDdl = (sql: string): string[] => sql.replace(/--[^\n]*$/gm, '').split(/;\s*\n/);

export interface SignupTestSchemaRunner {
  /** Runs ONE SQL statement (e.g. PrismaService.$executeRawUnsafe). */
  statement: (sql: string) => Promise<unknown>;
  /** Runs one whole migration file (e.g. pg Client.query). */
  file: (sql: string) => Promise<unknown>;
}

/** Applies the signup specs' schema and role seed to a fresh database (once per database). */
export async function applySignupTestSchema(repoRoot: string, run: SignupTestSchemaRunner): Promise<void> {
  const statements = [
    ...resolveIdentityMigrations(repoRoot).flatMap((p) => splitDdl(readFileSync(p, 'utf8'))),
    ...ENTITLEMENT_DDL,
    ...splitDdl(readFileSync(resolve(repoRoot, ENTITLEMENT_PROVENANCE_MIGRATION), 'utf8')),
  ];
  for (const stmt of statements) if (stmt.trim().length > 0) await run.statement(stmt.trim());
  // D-7(b) S4b part 2 — the sign-in link tables are auth-service's (auth_storage); the signup paths read their
  // facts (in-process test support) there. The move migration runs whole-file AFTER the identity set.
  await run.statement('CREATE SCHEMA IF NOT EXISTS auth_storage');
  await run.file(readFileSync(resolve(repoRoot, AUTH_STORAGE_SIGN_IN_LINKS_MIGRATION), 'utf8'));
  await run.statement(
    `INSERT INTO identity."Role" (id, key, description, is_active, updated_at) VALUES
       ('${SIGNUP_TEST_TENANT_OWNER_ROLE_ID}', 'tenant_owner', 'Tenant Owner', true, now()),
       ('${SIGNUP_TEST_TENANT_ADMIN_ROLE_ID}', 'tenant_admin', 'Tenant Admin', true, now())`,
  );
  for (const m of SUBSCRIPTION_MIGRATIONS) await run.file(readFileSync(resolve(repoRoot, m), 'utf8'));
}

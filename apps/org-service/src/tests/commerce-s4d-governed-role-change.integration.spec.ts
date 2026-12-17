import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { PLATFORM_TENANT_SENTINEL_ID } from '@aramo/auth';
import { ARAMO_POSTGRES_TEST_IMAGE } from '@aramo/common';
import { IdentityAuditRepository, OrgIdentityCommandsService, PrismaService as IdentityPrismaService, sqlCommercialOrgDirectory } from '@aramo/identity';
import { CommercialAuditRepository, CommercialChangeRequestService, CommercialOperatorRepository, CommercialPolicyRepository, SubscriptionPrismaService } from '@aramo/subscription';
import { commercialPlatformRoleSyncOverOrg, type CommercialActor, type CommercialPlatformRoleSync, type CommercialPlatformRoleSyncInput } from '@aramo/commerce-contracts';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// eslint-disable-next-line @nx/enforce-module-boundaries -- test-only real-Postgres support shared with the libs/subscription CCP specs (TD-A3-19 precedent; CLAUDE.md "one shared test helper")
import { CCP_BUNDLES, PLATFORM_TENANT, addOperator, humanRef } from '../../../../libs/subscription/src/tests/support/ccp-a3-database.js';
// eslint-disable-next-line @nx/enforce-module-boundaries -- test-only real-Postgres support shared with the libs/subscription CCP specs
import { applyCcpA9Schema } from '../../../../libs/subscription/src/tests/support/ccp-a9-database.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) D-3 + ruling RQ-1 (PO 2026-12-16), S4d — the governed CCP role change after PO
// ruling H2's single transaction is split: commerce-service commits the change request (APPLIED, role sync PENDING),
// then org-service applies the platform role through roles/replace, governed platform mode (precheck dry run first;
// the change itself idempotent on change_request_id). Here both sides run on ONE real Postgres 17 (identity chain
// with the A9 last-owner trigger + the subscription chain + the role-sync table): commerce's change-request service
// is bound to org-service's REAL roles/replace handler (OrgIdentityCommandsService, caller `commerce`) through the
// SAME binding commerce-service uses in production (commercialPlatformRoleSyncOverOrg), with a hook before each call.
//   S4D-APPLY-1  a ROLE_GRANT applies whole: APPLIED, role + version bump + D9 attestation, role sync DONE, the
//                identity audit row names the change request;
//   S4D-ATOM-1   a failure in commerce's transaction (the D9 attestation) after a passing precheck changes NOTHING:
//                no role, no version bump, no attestation, request APPROVED, one APPLY_REFUSED, no role-sync row;
//   S4D-LAST-1   the last-owner protection: when the subject would be the last effective platform_owner the apply is
//                refused and the effective owners are untouched;
//   S4D-RETRY-1  org-service unreachable after the commit: APPLIED + role sync PENDING (role unchanged); the retry
//                worker's pass after the backoff completes it (DONE, role present, a system-actor event);
//   S4D-REFUSE-1 org-service refuses for good after the commit (the subject left the platform): REFUSED, the role
//                unchanged, never reverted, one COMMERCIAL_ROLE_SYNC_REFUSED event;
//   S4D-IDEM-1   a replay of an applied change_request_id changes nothing.
// Written for the gated run (ARAMO_RUN_INTEGRATION=1); not run in the S4d build (no Docker on that run).

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('COMMERCE-OWNER-1 S4d — the governed CCP role change across commerce and org (real Postgres 17)', { timeout: 120_000 }, () => {
  let container: StartedPostgreSqlContainer;
  let pg: Client;
  let prisma: SubscriptionPrismaService;
  let identityPrisma: IdentityPrismaService;
  let org: OrgIdentityCommandsService;
  let changeRequests: CommercialChangeRequestService;
  /** Runs before each org-service call (the precheck and the change), as a concurrent change or an outage would. */
  let beforeOrg: (input: CommercialPlatformRoleSyncInput) => Promise<void> = async () => undefined;
  const ctx = { platform_tenant_id: PLATFORM_TENANT, correlation_id: 's4d-spec' };
  let keyN = 0;
  const key = () => `s4d-key-${String(++keyN).padStart(6, '0')}`;
  const as = (user_id: string, roles: readonly string[]): CommercialActor => ({ user_id, actor_kind: 'user', scopes: [...new Set(roles.flatMap((r) => CCP_BUNDLES[r] ?? []))] });

  const rolesOf = async (user_id: string): Promise<string[]> =>
    (
      await pg.query(
        `SELECT r.key FROM identity."UserTenantMembershipRole" mr JOIN identity."UserTenantMembership" m ON m.id = mr.membership_id JOIN identity."Role" r ON r.id = mr.role_id WHERE m.user_id = $1 ORDER BY r.key`,
        [user_id],
      )
    ).rows.map((r) => r.key as string);
  const versionOf = async (user_id: string): Promise<number | null> =>
    ((await pg.query(`SELECT version FROM identity."AuthorizationVersion" WHERE principal_id = $1`, [user_id])).rows[0]?.version as number | undefined) ?? null;
  const stateOf = async (id: string): Promise<string> => (await pg.query(`SELECT state FROM subscription."CommercialChangeRequest" WHERE id = $1`, [id])).rows[0].state as string;
  const syncOf = async (id: string): Promise<{ role_sync_state: string; role_sync_attempts: number } | undefined> =>
    (await pg.query(`SELECT role_sync_state, role_sync_attempts FROM subscription."CommercialRoleSync" WHERE change_request_id = $1`, [id])).rows[0];
  const eventsOf = async (id: string): Promise<string[]> =>
    (await pg.query(`SELECT event_type FROM subscription."CommercialAuditEvent" WHERE change_request_id = $1 ORDER BY created_at, id`, [id])).rows.map((r) => r.event_type as string);
  const attestationsOf = async (user_id: string): Promise<number> =>
    Number((await pg.query(`SELECT count(*)::int AS n FROM subscription."CommercialOperatorAttestation" WHERE user_id = $1 AND revoked_at IS NULL`, [user_id])).rows[0].n);
  const effectiveOwners = async (): Promise<string[]> =>
    (
      await pg.query(
        `SELECT m.user_id::text AS u FROM identity."UserTenantMembershipRole" mr JOIN identity."UserTenantMembership" m ON m.id = mr.membership_id AND m.is_active JOIN identity."User" us ON us.id = m.user_id AND us.is_active JOIN identity."Role" r ON r.id = mr.role_id WHERE m.tenant_id = $1 AND r.key = 'platform_owner' ORDER BY 1`,
        [PLATFORM_TENANT],
      )
    ).rows.map((r) => r.u as string);

  async function roleChange(requester: string, action: 'ROLE_GRANT' | 'ROLE_REVOKE', payload: Record<string, unknown>): Promise<string> {
    const { request } = await changeRequests.create(as(requester, ['platform_owner']), { action_type: action, payload, reason: 's4d role change', idempotency_key: key() }, ctx);
    await changeRequests.submit(as(requester, ['platform_owner']), request.id, ctx);
    return request.id;
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    const url = container.getConnectionUri();
    pg = new Client({ connectionString: url });
    await pg.connect();
    prisma = new SubscriptionPrismaService(url);
    await prisma.$connect();
    identityPrisma = new IdentityPrismaService(url);
    await identityPrisma.$connect();
    // org-service's handler (only the governed platform mode is exercised: it needs the identity client and the audit).
    org = new OrgIdentityCommandsService(identityPrisma, {} as never, {} as never, new IdentityAuditRepository(identityPrisma), {} as never, {} as never, {} as never);
    // commerce-service's production binding over the handler, the verified caller `commerce`.
    const overOrg = commercialPlatformRoleSyncOverOrg({ replaceRoles: (req) => org.replaceRoles('commerce', req) });
    const sync: CommercialPlatformRoleSync = {
      replace: async (input) => {
        await beforeOrg(input);
        return overOrg.replace(input);
      },
    };
    const audit = new CommercialAuditRepository(prisma);
    const policies = new CommercialPolicyRepository(prisma);
    changeRequests = new CommercialChangeRequestService(prisma, audit, policies, new CommercialOperatorRepository(prisma, audit, policies, sqlCommercialOrgDirectory(prisma)), undefined, undefined, undefined, sync);
    expect(PLATFORM_TENANT).toBe(PLATFORM_TENANT_SENTINEL_ID);
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await identityPrisma?.$disconnect();
    await pg?.end();
    await container?.stop();
  }, 60_000);

  beforeEach(async () => {
    beforeOrg = async () => undefined;
    await applyCcpA9Schema(pg);
  }, 120_000);

  it('S4D-APPLY-1 a ROLE_GRANT approved by a distinct owner applies whole: APPLIED, role + version bump + D9 attestation, role sync DONE, the identity audit row names the change request', async () => {
    const P1 = await addOperator(pg, ['platform_owner']);
    const P2 = await addOperator(pg, ['platform_owner']);
    const X = await addOperator(pg, [], { attested: false });
    const id = await roleChange(P1, 'ROLE_GRANT', { subject_user_id: X, role_key: 'finance_admin', human_ref_hash: humanRef('human:s4d-x') });
    const v0 = await versionOf(X);
    const out = await changeRequests.approve(as(P2, ['platform_owner']), id, { step_index: 0 }, ctx);
    expect(out.apply).toMatchObject({ applied: true, reason: null, detail: { role_sync: 'DONE' } });
    expect(out.request.state).toBe('APPLIED');
    expect(await rolesOf(X)).toEqual(['finance_admin']);
    expect(await versionOf(X)).toBe((v0 ?? 1) + 1);
    expect(await attestationsOf(X)).toBe(1);
    expect(await syncOf(id)).toEqual({ role_sync_state: 'DONE', role_sync_attempts: 1 });
    expect((await eventsOf(id)).slice(-3)).toEqual(['COMMERCIAL_OPERATOR_ATTESTATION_RECORDED', 'COMMERCIAL_CHANGE_REQUEST_APPLIED', 'COMMERCIAL_ROLE_SYNC_DONE']);
    const ident = (await pg.query(`SELECT event_payload FROM identity."IdentityAuditEvent" WHERE event_type = 'identity.tenant_user.role_assigned' AND subject_id = $1`, [X])).rows;
    expect(ident).toHaveLength(1);
    expect(ident[0].event_payload).toMatchObject({ change_request_id: id, after_role_keys: ['finance_admin'], source: 'commerce' });
  });

  it('S4D-ATOM-1 a failure in commerce\'s transaction after a passing precheck changes nothing: no role, no version bump, no attestation, request APPROVED, one APPLY_REFUSED, no role-sync row', async () => {
    const P1 = await addOperator(pg, ['platform_owner']);
    const P2 = await addOperator(pg, ['platform_owner']);
    const X = await addOperator(pg, [], { attested: false });
    const HX = humanRef('human:s4d-atom');
    const id = await roleChange(P1, 'ROLE_GRANT', { subject_user_id: X, role_key: 'finance_admin', human_ref_hash: HX });
    // Between approval and apply, another account of the same human is attested: the precheck passes, then the D9
    // attestation insert (one active attestation per human) fails inside commerce's transaction.
    const Y = await addOperator(pg, [], { attested: false });
    beforeOrg = async (input) => {
      if (!input.dry_run) return;
      await pg.query(
        `INSERT INTO subscription."CommercialOperatorAttestation" (id, user_id, human_ref_hash, statement_version, method, attested_by, attested_at) VALUES (gen_random_uuid(), $1, $2, 'D9-v1', 'PLATFORM_OWNER', $3, now())`,
        [Y, HX, P1],
      );
    };
    const v0 = await versionOf(X);
    const out = await changeRequests.approve(as(P2, ['platform_owner']), id, { step_index: 0 }, ctx);
    expect(out.apply?.applied).toBe(false);
    expect(await rolesOf(X)).toEqual([]);
    expect(await versionOf(X)).toBe(v0);
    expect(await attestationsOf(X)).toBe(0);
    expect(await stateOf(id)).toBe('APPROVED');
    expect(await syncOf(id)).toBeUndefined();
    const events = await eventsOf(id);
    expect(events).not.toContain('COMMERCIAL_CHANGE_REQUEST_APPLIED');
    expect(events.filter((e) => e === 'COMMERCIAL_CHANGE_REQUEST_APPLY_REFUSED')).toHaveLength(1);
  });

  it('S4D-LAST-1 when the subject would be left as the last effective platform_owner, the apply is refused and the effective owners are untouched', async () => {
    const P1 = await addOperator(pg, ['platform_owner']);
    const P2 = await addOperator(pg, ['platform_owner']);
    const P3 = await addOperator(pg, ['platform_owner']);
    const id = await roleChange(P1, 'ROLE_REVOKE', { subject_user_id: P3, role_key: 'platform_owner' });
    // After commerce's NC-5 re-check passed, at the org precheck, the requester and the approver stop being
    // effective owners: P3 is the last, and org-service's last-owner trigger refuses the removal.
    beforeOrg = async (input) => {
      if (input.dry_run) await pg.query(`UPDATE identity."User" SET is_active = false, updated_at = now() WHERE id = ANY($1::uuid[])`, [[P1, P2]]);
    };
    const v0 = await versionOf(P3);
    const out = await changeRequests.approve(as(P2, ['platform_owner']), id, { step_index: 0 }, ctx);
    expect(out.apply).toMatchObject({ applied: false, reason: 'PLATFORM_LAST_OWNER' });
    expect(await effectiveOwners()).toEqual([P3]);
    expect(await rolesOf(P3)).toEqual(['platform_owner']);
    expect(await versionOf(P3)).toBe(v0);
    expect(await stateOf(id)).toBe('APPROVED');
    expect(await syncOf(id)).toBeUndefined();
    expect(await eventsOf(id)).not.toContain('COMMERCIAL_CHANGE_REQUEST_APPLIED');
  });

  it('S4D-RETRY-1 org-service unreachable after the commit: APPLIED + role sync PENDING with the role unchanged; the retry pass after the backoff completes it (DONE, a system-actor event)', async () => {
    const P1 = await addOperator(pg, ['platform_owner']);
    const P2 = await addOperator(pg, ['platform_owner']);
    const X = await addOperator(pg, []);
    const id = await roleChange(P1, 'ROLE_GRANT', { subject_user_id: X, role_key: 'support_admin' });
    let down = true;
    beforeOrg = async (input) => {
      if (!input.dry_run && down) throw new Error('ORG_SERVICE_UNAVAILABLE (simulated outage)');
    };
    const out = await changeRequests.approve(as(P2, ['platform_owner']), id, { step_index: 0 }, ctx);
    expect(out.apply).toMatchObject({ applied: true, detail: { role_sync: 'PENDING' } });
    expect(await stateOf(id)).toBe('APPLIED');
    expect(await rolesOf(X)).toEqual([]);
    expect(await syncOf(id)).toEqual({ role_sync_state: 'PENDING', role_sync_attempts: 1 });
    // Before the backoff nothing is retried; after it the worker's pass completes the change.
    expect(await changeRequests.retryPendingRoleSyncs(new Date(), ctx)).toMatchObject({ attempted: 0 });
    down = false;
    expect(await changeRequests.retryPendingRoleSyncs(new Date(Date.now() + 120_000), ctx)).toEqual({ attempted: 1, done: 1, refused: 0, pending: 0 });
    expect(await rolesOf(X)).toEqual(['support_admin']);
    expect(await syncOf(id)).toEqual({ role_sync_state: 'DONE', role_sync_attempts: 2 });
    const done = (await pg.query(`SELECT actor_type, actor_id FROM subscription."CommercialAuditEvent" WHERE change_request_id = $1 AND event_type = 'COMMERCIAL_ROLE_SYNC_DONE'`, [id])).rows;
    expect(done).toEqual([{ actor_type: 'system', actor_id: null }]);
  });

  it('S4D-REFUSE-1 org-service refuses for good after the commit (the subject left the platform): REFUSED, the role unchanged and never reverted, one COMMERCIAL_ROLE_SYNC_REFUSED', async () => {
    const P1 = await addOperator(pg, ['platform_owner']);
    const P2 = await addOperator(pg, ['platform_owner']);
    const X = await addOperator(pg, []);
    const id = await roleChange(P1, 'ROLE_GRANT', { subject_user_id: X, role_key: 'catalog_manager' });
    beforeOrg = async (input) => {
      if (!input.dry_run) await pg.query(`UPDATE identity."UserTenantMembership" SET is_active = false, updated_at = now() WHERE user_id = $1`, [X]);
    };
    const out = await changeRequests.approve(as(P2, ['platform_owner']), id, { step_index: 0 }, ctx);
    expect(out.apply).toMatchObject({ applied: true, detail: { role_sync: 'REFUSED', role_sync_error: 'SUBJECT_NOT_PLATFORM_MEMBER' } });
    expect(await stateOf(id)).toBe('APPLIED');
    expect(await rolesOf(X)).toEqual([]);
    expect(await syncOf(id)).toEqual({ role_sync_state: 'REFUSED', role_sync_attempts: 1 });
    expect((await eventsOf(id)).filter((e) => e === 'COMMERCIAL_ROLE_SYNC_REFUSED')).toHaveLength(1);
    // Terminal: the retry pass leaves it alone.
    expect(await changeRequests.retryPendingRoleSyncs(new Date(Date.now() + 7_200_000), ctx)).toMatchObject({ attempted: 0 });
  });

  it('S4D-IDEM-1 a replay of an applied change_request_id changes nothing (changed false, no version bump)', async () => {
    const P1 = await addOperator(pg, ['platform_owner']);
    const P2 = await addOperator(pg, ['platform_owner']);
    const X = await addOperator(pg, []);
    const id = await roleChange(P1, 'ROLE_GRANT', { subject_user_id: X, role_key: 'read_only_auditor' });
    await changeRequests.approve(as(P2, ['platform_owner']), id, { step_index: 0 }, ctx);
    const v1 = await versionOf(X);
    const replay = await org.replaceRoles('commerce', {
      tenant_id: PLATFORM_TENANT,
      user_id: X,
      role_keys: ['read_only_auditor'],
      expected_role_keys: [],
      change_request_id: id,
      actor: { actor_type: 'system', actor_id: null },
      request_id: 's4d-replay',
    });
    expect(replay).toMatchObject({ changed: false, role_keys: ['read_only_auditor'] });
    expect(await versionOf(X)).toBe(v1);
  });
});

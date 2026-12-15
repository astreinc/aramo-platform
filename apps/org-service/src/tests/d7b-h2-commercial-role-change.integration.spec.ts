import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { PLATFORM_TENANT_SENTINEL_ID } from '@aramo/auth';
import { ARAMO_POSTGRES_TEST_IMAGE } from '@aramo/common';
import {
  CommercialAuditRepository,
  CommercialChangeRequestService,
  CommercialOperatorRepository,
  CommercialPolicyRepository,
  SubscriptionPrismaService,
  type CommercialActor,
  type CommercialRoleChangeCommand,
} from '@aramo/subscription';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// eslint-disable-next-line @nx/enforce-module-boundaries -- test-only real-Postgres support shared with the libs/subscription CCP specs (TD-A3-19 precedent; CLAUDE.md "one shared test helper")
import { CCP_BUNDLES, PLATFORM_TENANT, addOperator, humanRef } from '../../../../libs/subscription/src/tests/support/ccp-a3-database.js';
// eslint-disable-next-line @nx/enforce-module-boundaries -- test-only real-Postgres support shared with the libs/subscription CCP specs
import { applyCcpA9Schema } from '../../../../libs/subscription/src/tests/support/ccp-a9-database.js';
import { OrgPlatformCommandsService } from '../app/platform-commands/org-platform-commands.service.js';
import { sqlCommercialOrgDirectory } from '@aramo/identity';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 + PO ruling H2 (2026-12-15) — the governed CCP
// role change is ONE org-service command: platform-admin's approval reaches POST
// /internal/org/commercial/role-change/apply (here: OrgPlatformCommandsService.applyCommercialRoleChange, the
// handler behind it), which runs the whole apply — request lock + integrity, the NC-5 live re-check,
// APPROVED → APPLYING → APPLIED, the UserTenantMembershipRole insert / delete, the AuthorizationVersion bump, the
// D9 attestation, the last-effective-platform_owner trigger, the audit event — in ONE transaction of org-service's
// login. Proven here on real Postgres 17 (the identity chain with the A9 trigger + the subscription chain):
//   H2-APPLY-1  the command applies a grant whole (role + attestation + version bump + APPLIED event);
//   H2-ATOM-1   a failure AFTER the role row is written rolls the WHOLE apply back (no role, no version bump, no
//               attestation, request still APPROVED) and only the APPLY_REFUSED event is recorded;
//   H2-LAST-1   the last-owner protection: when the live roster no longer carries the chain (the subject would be
//               the last effective platform_owner), the command refuses and nothing changes — the effective
//               owners are untouched. (The DB trigger backstop itself: A9-LO-1..3 in libs/subscription.)
// Written for the gated run (ARAMO_RUN_INTEGRATION=1); not run in the S3b part 2 build (no Docker on that run).

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('D-7(b) H2 — the CCP role change as ONE org-service command (real Postgres 17)', { timeout: 120_000 }, () => {
  let container: StartedPostgreSqlContainer;
  let pg: Client;
  let prisma: SubscriptionPrismaService;
  let changeRequests: CommercialChangeRequestService;
  let handler: OrgPlatformCommandsService;
  /** Runs between the approval and the command, as a concurrent change would. */
  let beforeApply: () => Promise<void> = async () => undefined;
  const ctx = { platform_tenant_id: PLATFORM_TENANT, correlation_id: 'd7b-h2-spec' };
  let keyN = 0;
  const key = () => `h2-key-${String(++keyN).padStart(6, '0')}`;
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
    const { request } = await changeRequests.create(as(requester, ['platform_owner']), { action_type: action, payload, reason: 'h2 role change', idempotency_key: key() }, ctx);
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
    const audit = new CommercialAuditRepository(prisma);
    const policies = new CommercialPolicyRepository(prisma);
    // The approval side (platform-admin) reaches the apply ONLY through the port; the port is bound to the
    // org-service handler (as the signed client is in production), after the concurrent-change hook.
    const port: CommercialRoleChangeCommand = {
      apply: async ({ actor, change_request_id, ctx: c, request_id }) => {
        await beforeApply();
        const r = await handler.applyCommercialRoleChange({ change_request_id, actor: { user_id: actor.user_id, actor_kind: actor.actor_kind }, correlation_id: c.correlation_id, request_id });
        return { applied: r.applied, reason: r.reason, detail: r.detail };
      },
    };
    changeRequests = new CommercialChangeRequestService(prisma, audit, policies, new CommercialOperatorRepository(prisma, audit, policies, sqlCommercialOrgDirectory(prisma)), undefined, undefined, undefined, port);
    // org-service's handler: its own CommercialChangeRequestService (no port — it IS the owner).
    handler = new OrgPlatformCommandsService({} as never, new CommercialChangeRequestService(prisma, audit, policies, new CommercialOperatorRepository(prisma, audit, policies, sqlCommercialOrgDirectory(prisma))), prisma);
    expect(PLATFORM_TENANT).toBe(PLATFORM_TENANT_SENTINEL_ID);
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pg?.end();
    await container?.stop();
  }, 60_000);

  beforeEach(async () => {
    beforeApply = async () => undefined;
    await applyCcpA9Schema(pg);
  }, 120_000);

  it('H2-APPLY-1 a ROLE_GRANT approved by a distinct owner is applied whole by the command: role, D9 attestation, version bump, APPLIED event', async () => {
    const P1 = await addOperator(pg, ['platform_owner']);
    const P2 = await addOperator(pg, ['platform_owner']);
    const X = await addOperator(pg, [], { attested: false });
    const id = await roleChange(P1, 'ROLE_GRANT', { subject_user_id: X, role_key: 'finance_admin', human_ref_hash: humanRef('human:h2-x') });
    const v0 = await versionOf(X);
    const out = await changeRequests.approve(as(P2, ['platform_owner']), id, { step_index: 0 }, ctx);
    expect(out.apply).toMatchObject({ applied: true, reason: null });
    expect(out.request.state).toBe('APPLIED');
    expect(await rolesOf(X)).toEqual(['finance_admin']);
    expect(await versionOf(X)).toBe((v0 ?? 1) + 1);
    expect(await attestationsOf(X)).toBe(1);
    expect((await eventsOf(id)).slice(-2)).toEqual(['COMMERCIAL_OPERATOR_ATTESTATION_RECORDED', 'COMMERCIAL_CHANGE_REQUEST_APPLIED']);
  });

  it('H2-ATOM-1 a failure after the role row is written rolls the whole apply back: no role, no version bump, no attestation, request APPROVED, one APPLY_REFUSED event', async () => {
    const P1 = await addOperator(pg, ['platform_owner']);
    const P2 = await addOperator(pg, ['platform_owner']);
    const X = await addOperator(pg, [], { attested: false });
    const HX = humanRef('human:h2-atom');
    const id = await roleChange(P1, 'ROLE_GRANT', { subject_user_id: X, role_key: 'finance_admin', human_ref_hash: HX });
    // Between approval and apply, another account of the same human is attested: the role insert succeeds,
    // then the D9 attestation insert (one active attestation per human) fails inside the same transaction.
    const Y = await addOperator(pg, [], { attested: false });
    beforeApply = async () => {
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
    const events = await eventsOf(id);
    expect(events).not.toContain('COMMERCIAL_CHANGE_REQUEST_APPLIED');
    expect(events.filter((e) => e === 'COMMERCIAL_CHANGE_REQUEST_APPLY_REFUSED')).toHaveLength(1);
  });

  it('H2-LAST-1 when the subject would be left as the last effective platform_owner, the command refuses and the effective owners are untouched', async () => {
    const P1 = await addOperator(pg, ['platform_owner']);
    const P2 = await addOperator(pg, ['platform_owner']);
    const P3 = await addOperator(pg, ['platform_owner']);
    const id = await roleChange(P1, 'ROLE_REVOKE', { subject_user_id: P3, role_key: 'platform_owner' });
    // Between approval and apply, the requester and the approver stop being effective owners: P3 is the last.
    beforeApply = async () => {
      await pg.query(`UPDATE identity."User" SET is_active = false, updated_at = now() WHERE id = ANY($1::uuid[])`, [[P1, P2]]);
    };
    const v0 = await versionOf(P3);
    const out = await changeRequests.approve(as(P2, ['platform_owner']), id, { step_index: 0 }, ctx);
    expect(out.apply?.applied).toBe(false);
    expect(await effectiveOwners()).toEqual([P3]);
    expect(await rolesOf(P3)).toEqual(['platform_owner']);
    expect(await versionOf(P3)).toBe(v0);
    expect(await stateOf(id)).toBe('APPROVED');
    expect(await eventsOf(id)).not.toContain('COMMERCIAL_CHANGE_REQUEST_APPLIED');
  });
});

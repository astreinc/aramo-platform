import { v7 as uuidv7 } from 'uuid';
import {
  CommercialOrgDirectoryUnboundError,
  type CommercialPlatformRoles,
  D9_STATEMENT_VERSION,
  PLATFORM_OWNER_ROLE_KEY,
  deterministicMembershipRoleId,
  BOOTSTRAP_TARGET_EMAIL,
  BOOTSTRAP_PLATFORM_TENANT_ID,
  PLATFORM_OWNER_BOOTSTRAP_EVENT,
  PlatformOwnerBootstrapRefusedError,
  PlatformOwnerBootstrapInput,
  PlatformOwnerBootstrapResult,
  assertBootstrapArguments,
} from '@aramo/commerce-contracts';

import type { PrismaService } from '../prisma/prisma.service.js';

import { effectivePlatformOwners, grantPlatformRole } from './commercial-role-change.js';
import { CommercialPolicyRepository } from './commercial-policy.repository.js';

/**
 * D-7(b) (LOCKED) + PO ruling H2 — runs ONLY inside org-service (POST /internal/org/commercial/platform-owner-bootstrap,
 * on its aramo_org_rw login): the CLI reaches it through that signed command, never against the database. `roles` is
 * org-service's in-process platform-role port (R-6): the identity reads and the grant run inside THIS transaction.
 */
export async function runPlatformOwnerBootstrap(prisma: PrismaService, bound: CommercialPlatformRoles | undefined, input: PlatformOwnerBootstrapInput): Promise<PlatformOwnerBootstrapResult> {
  assertBootstrapArguments(input);
  // Unbound ⇒ fail closed (never an identity read from this library).
  if (bound === undefined) throw new CommercialOrgDirectoryUnboundError();
  const roles = bound;
  // A1-2(5): no ACTIVE commercial policy → the audit stream cannot record the event: fail closed.
  const policy = await new CommercialPolicyRepository(prisma).getActivePolicy();
  const now = input.now ?? new Date();
  const T = BOOTSTRAP_PLATFORM_TENANT_ID;

  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('ccp:bootstrap:platform_owner', 0))`;
      const targets = await roles.bootstrapTargets(tx, { email: BOOTSTRAP_TARGET_EMAIL, platform_tenant_id: T, role_key: 'super_admin' });
      if (targets.length === 0) throw new PlatformOwnerBootstrapRefusedError('TARGET_NOT_FOUND');
      if (targets.length > 1) throw new PlatformOwnerBootstrapRefusedError('TARGET_AMBIGUOUS', { holders: targets.length });
      const target = targets[0] as { user_id: string; user_active: boolean; membership_active: boolean };
      if (!target.user_active || !target.membership_active) throw new PlatformOwnerBootstrapRefusedError('TARGET_INACTIVE', { user_id: target.user_id });

      const owners = await effectivePlatformOwners(roles, tx, T);
      if (owners.includes(target.user_id)) return { outcome: 'NOOP_ALREADY_GRANTED' as const, user_id: target.user_id };

      const prior = await tx.commercialAuditEvent.count({ where: { event_type: PLATFORM_OWNER_BOOTSTRAP_EVENT } });
      if (prior > 0) throw new PlatformOwnerBootstrapRefusedError('ALREADY_BOOTSTRAPPED', { prior_events: prior });
      const others = owners.filter((u) => u !== target.user_id);
      if (others.length > 0) throw new PlatformOwnerBootstrapRefusedError('OTHER_PLATFORM_OWNER_EXISTS', { holders: others.length });

      const membership_id = (await roles.membershipId(tx, { platform_tenant_id: T, user_id: target.user_id })) as string;
      const { membership_role_id } = await grantPlatformRole(roles, tx, T, {
        user_id: target.user_id,
        role_key: PLATFORM_OWNER_ROLE_KEY,
        id: deterministicMembershipRoleId(`ccp-a9:bootstrap:${membership_id}:${PLATFORM_OWNER_ROLE_KEY}`),
      });

      // D9 (method BOOTSTRAP, self). An active attestation of the target is reused.
      const active = await tx.commercialOperatorAttestation.findFirst({ where: { user_id: target.user_id, revoked_at: null }, select: { id: true } });
      let attestation_id = active?.id ?? null;
      if (attestation_id === null) {
        const used = await tx.commercialOperatorAttestation.findFirst({ where: { human_ref_hash: input.human_ref_hash, revoked_at: null }, select: { id: true } });
        if (used !== null) throw new PlatformOwnerBootstrapRefusedError('HUMAN_REF_IN_USE');
        const a = await tx.commercialOperatorAttestation.create({
          data: {
            id: uuidv7(),
            user_id: target.user_id,
            human_ref_hash: input.human_ref_hash,
            statement_version: D9_STATEMENT_VERSION,
            method: 'BOOTSTRAP',
            attested_by: target.user_id,
            attested_at: now,
          },
        });
        attestation_id = a.id;
      }

      const audit_event_id = uuidv7();
      await tx.commercialAuditEvent.create({
        data: {
          id: audit_event_id,
          actor_id: null,
          actor_type: 'system',
          actor_role_keys: [],
          event_type: PLATFORM_OWNER_BOOTSTRAP_EVENT,
          is_exception: true,
          tenant_id: null,
          subject: `platform_operator:${target.user_id}`,
          policy_version_id: policy.version_id,
          payload: {
            exception_kind: 'BOOTSTRAP',
            granted_source: 'MIGRATION',
            target_user_id: target.user_id,
            role_granted: PLATFORM_OWNER_ROLE_KEY,
            membership_id,
            membership_role_id,
            attestation_id,
            executed_by: input.executed_by,
            po_authorization_ref: input.po_authorization_ref,
            instrument: 'Aramo-T2-F1-H3-Production-Platform-Owner-Bootstrap-Directive-Amendment-A1-CCP-Confirmation-v1_0 A1-2',
          },
          correlation_id: input.correlation_id,
          created_at: now,
        },
      });
      return { outcome: 'GRANTED' as const, user_id: target.user_id, membership_role_id, attestation_id, audit_event_id };
    },
    { timeout: 15_000, maxWait: 10_000 },
  );
}

import { Injectable } from '@nestjs/common';
import {
  checkChainSatisfiable,
  type RosterEntry,
  COMMERCIAL_ACTIONS,
  COMMERCIAL_ROLE_CHANGE_ROLE_KEYS,
  resolveRequiredChain,
  type CommercialActionType,
  type CommercialChainRule,
  type LiveOperator,
  type CommercialPolicyContent,
  requirePlatformRoles,
  PLATFORM_OWNER_ROLE_KEY,
  CommercialRosterView,
  chainFulfillability,
} from '@aramo/commerce-contracts';

import { PrismaService } from '../prisma/prisma.service.js';

import { effectivePlatformOwners } from './commercial-role-change.js';
import { CommercialPolicyRepository } from './commercial-policy.repository.js';
import { CommercialOperatorRepository } from './commercial-operator.repository.js';

const COMMERCIAL_ROLES = new Set<string>(COMMERCIAL_ROLE_CHANGE_ROLE_KEYS);

@Injectable()
export class CommercialOperatorRosterService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly operators: CommercialOperatorRepository,
    private readonly policies: CommercialPolicyRepository,
  ) {}

  async read(platform_tenant_id: string): Promise<CommercialRosterView> {
    const policy = await this.policies.getActivePolicy();
    const roster: LiveOperator[] = await this.operators.readRoster(this.prisma, platform_tenant_id);
    const ids = roster.map((r) => r.user_id);
    // D-7(b) — the operators' names are org-service's (COMMERCIAL_ORG_DIRECTORY).
    const byId = ids.length === 0 ? new Map<string, { email: string; display_name: string | null }>() : await this.operators.orgDirectory().users(ids);
    const owners = await effectivePlatformOwners(requirePlatformRoles(this.operators.orgDirectory()), this.prisma, platform_tenant_id);
    const pending = await this.prisma.commercialChangeRequest.findMany({
      where: { action_type: { in: ['ROLE_GRANT', 'ROLE_REVOKE'] }, state: { in: ['DRAFT', 'PENDING_APPROVAL'] } },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      select: { id: true, action_type: true, state: true, payload: true },
    });
    const operators = roster.map((r) => {
      const u = byId.get(r.user_id);
      return {
        user_id: r.user_id,
        email: u?.email ?? null,
        display_name: u?.display_name ?? null,
        role_keys: [...r.role_keys],
        commercial_role_keys: r.role_keys.filter((k) => COMMERCIAL_ROLES.has(k)),
        attested: r.attested,
        is_last_owner: owners.length === 1 && owners[0] === r.user_id && r.role_keys.includes(PLATFORM_OWNER_ROLE_KEY),
        pending_role_requests: pending
          .filter((p) => (p.payload as Record<string, unknown> | null)?.['subject_user_id'] === r.user_id)
          .map((p) => ({ id: p.id, action_type: p.action_type, role_key: String((p.payload as Record<string, unknown>)['role_key'] ?? ''), state: p.state })),
      };
    });
    const chains = chainFulfillability(roster, policy.content);
    return { operators, chains, all_fulfillable: chains.every((c) => c.fulfillable) };
  }
}

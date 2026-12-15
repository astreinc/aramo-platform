import type { PrismaService } from '../prisma/prisma.service.js';

import type { CommercialAuditRepository } from './commercial-audit.repository.js';
import { CommercialChangeRequestService, type CommercialClock } from './commercial-change-request.service.js';
import type { CommercialOperatorRepository } from './commercial-operator.repository.js';
import type { CommercialPolicyRepository } from './commercial-policy.repository.js';
import type { CommercialRoleChangeCommand } from './commercial-role-change.command.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 + PO ruling H2 — in production the governed
// role-change apply is org-service's command (POST /internal/org/commercial/role-change/apply), which runs
// CommercialChangeRequestService.applyRoleChange in ONE transaction of org-service's login. The gated DB specs
// have one database for both sides, so they bind the port to the SAME applyRoleChange in-process — the shape
// org-service answers (applied / reason / detail) — and keep proving the whole approve → apply chain.
// Test-only: production code never binds the port in-process (unbound = refused, fail closed).
export function changeRequestsWithInProcessRoleChange(
  prisma: PrismaService,
  audit: CommercialAuditRepository,
  policies: CommercialPolicyRepository,
  operators: CommercialOperatorRepository,
  clock?: CommercialClock,
): CommercialChangeRequestService {
  const bound: { svc?: CommercialChangeRequestService } = {};
  const command: CommercialRoleChangeCommand = {
    apply: async ({ actor, change_request_id, ctx }) => {
      if (bound.svc === undefined) throw new Error('change-request service not constructed');
      const out = await bound.svc.applyRoleChange({ ...actor, scopes: [] }, change_request_id, ctx);
      return { applied: out.applied, reason: out.reason, detail: out.detail };
    },
  };
  bound.svc = new CommercialChangeRequestService(prisma, audit, policies, operators, clock, undefined, undefined, command);
  return bound.svc;
}

/**
 * The same in-process apply for a spec that boots platform-admin's AppModule (which binds the port to the signed
 * org-service client): the app graph's own CommercialChangeRequestService, resolved lazily.
 */
export function inProcessRoleChangeCommandOf(ref: { get<T>(token: unknown, opts: { strict: boolean }): T }): CommercialRoleChangeCommand {
  return {
    apply: async ({ actor, change_request_id, ctx }) => {
      const svc = ref.get<CommercialChangeRequestService>(CommercialChangeRequestService, { strict: false });
      const out = await svc.applyRoleChange({ ...actor, scopes: [] }, change_request_id, ctx);
      return { applied: out.applied, reason: out.reason, detail: out.detail };
    },
  };
}

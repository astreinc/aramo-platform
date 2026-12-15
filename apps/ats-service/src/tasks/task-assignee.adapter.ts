import { Inject, Injectable } from '@nestjs/common';
import { ORG_IDENTITY_DIRECTORY, type OrgIdentityDirectory } from '@aramo/org-connections';
import type { TaskAssigneeValidator } from '@aramo/task';

// Tasks backend — TaskAssigneeAdapter (live implementation of the
// TASK_ASSIGNEE_VALIDATOR port declared in libs/task).
//
// Validates an assignee is an ACTIVE within-tenant member via
// org-service's memberships contract (D-7(b) R-3; the substrate behind GET /v1/tenant/users).
// The adapter is the only place libs/task (via its port) and libs/identity
// meet — both stay leaf-clean (libs/task has NO @aramo/identity import). The
// TenantCognitoAdapter / AuditFinancialsGateAdapter precedent.
@Injectable()
export class TaskAssigneeAdapter implements TaskAssigneeValidator {
  constructor(@Inject(ORG_IDENTITY_DIRECTORY) private readonly identity: OrgIdentityDirectory) {}

  async isActiveTenantMember(args: {
    tenant_id: string;
    user_id: string;
  }): Promise<boolean> {
    const membership = await this.identity.membership({
      tenant_id: args.tenant_id,
      user_id: args.user_id,
    });
    return membership !== null && membership.is_active === true;
  }
}

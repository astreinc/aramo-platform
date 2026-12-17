import { Inject, Injectable } from '@nestjs/common';
import { TENANT_CAPABILITIES_READER, type TenantCapabilitiesReader } from '@aramo/commerce-contracts';
import { ORG_IDENTITY_DIRECTORY, type OrgIdentityDirectory } from '@aramo/org-connections';
import type { PlanEligibilityPort, PlanEligibilityRule } from '@aramo/subscription';

// Commercial Plans Amendment A1 — Business Professional requires a QUALIFYING
// Aramo ATS subscription.
//
// What the platform can prove today: the tenant's live `ats` entitlement (the
// backend-authoritative ATS access) and that the tenant is ACTIVE. What it
// cannot prove: that the ATS relationship is PAID — ATS has no commercial
// subscription record in this platform. A1 review: entitlement alone must not
// silently stand in for "paid and qualifying", so the rule is OFF until the PO
// confirms which rule qualifies:
//   SIGN_PROFESSIONAL_ELIGIBILITY=ATS_ENTITLEMENT  → live `ats` + ACTIVE tenant
//   unset / anything else                          → nobody is eligible
// Unknown plan rules are never satisfied. Every check reads live state, so a
// removed entitlement or a suspended tenant is seen at the next check.
@Injectable()
export class AtsPlanEligibilityAdapter implements PlanEligibilityPort {
  constructor(
    // COMMERCE-OWNER-1 S4a — in commerce-service the live entitlement is the local plan-access repository
    // (EntitlementModule's TENANT_CAPABILITIES_READER), not a signed call to itself.
    @Inject(TENANT_CAPABILITIES_READER) private readonly entitlements: TenantCapabilitiesReader,
    // D-7(b) R-3 — the tenant status comes from org-service's tenants/by-id contract.
    @Inject(ORG_IDENTITY_DIRECTORY) private readonly org: OrgIdentityDirectory,
  ) {}

  async isEligible(tenant_id: string, rule: PlanEligibilityRule, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
    if (rule !== 'ATS_SUBSCRIPTION') return false;
    if (env['SIGN_PROFESSIONAL_ELIGIBILITY']?.trim() !== 'ATS_ENTITLEMENT') return false;
    const tenant = await this.org.tenant({ tenant_id });
    if (tenant === null || tenant.status !== 'ACTIVE') return false;
    return (await this.entitlements.getCapabilities(tenant_id)).has('ats');
  }
}

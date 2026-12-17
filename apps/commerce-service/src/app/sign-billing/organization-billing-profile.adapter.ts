import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ORG_IDENTITY_COMMANDS, ORG_IDENTITY_DIRECTORY, type OrgIdentityCommands, type OrgIdentityDirectory } from '@aramo/org-connections';
import { BILLING_REGION_US, organizationProfileIneligibility } from '@aramo/identity-contracts';
import { BillingRegionService } from '@aramo/subscription';
import { type OrganizationBillingProfile, type OrganizationBillingProfilePort, type OrganizationProfileRefusal } from '@aramo/commerce-contracts';

// Aramo-Sign-Signup-Federated-Owner Amendment A1 (Organization Details, US only;
// LOCKED) §2.6 — the organization billing profile, read from the identity tenant
// profile (the registered organization address, refinement B item 1). Eligible
// only when US, 50 states + DC, and the required fields are present (the same
// rule the signup form and the profile lock use). Checkout locks the tenant's
// profile to the US (§2.5).
//
// India Billing Regions + Razorpay (directive v1.0 §2, §4.9) — a non-US organization (India) is eligible
// only while its billing region sells to BUSINESS (region and Business switches ON, gateway configured);
// the US rule above is unchanged. Checkout then holds the profile to the routed region.
//
// Domain-Enforcement P3 §4 (sending gate, ruling 5) — the tenant's email-domain
// claim must be AUTHORITATIVE for a new self-service subscription. No binding or
// a failed lookup is NOT authoritative (fail closed).
//
// D-7(b) (LOCKED) — Sign reads and writes none of the identity schema: the profile and the domain-claim authority
// are org-service's tenants/by-id answer (R-3; `domain_authoritative`, typed divergence SU-DV-2), and the region
// hold is org-service's tenants/billing-region/lock command (R-4, caller commerce since COMMERCE-OWNER-1 S4a, per-caller region policy).
@Injectable()
export class OrganizationBillingProfileAdapter implements OrganizationBillingProfilePort {
  private readonly log = new Logger(OrganizationBillingProfileAdapter.name);

  constructor(
    // D-7(b) R-3 — the registered organization profile comes from org-service's tenants/by-id contract.
    @Inject(ORG_IDENTITY_DIRECTORY) private readonly org: OrgIdentityDirectory,
    // D-7(b) R-4 — the region hold is an org-service command (signed as `sign`).
    @Inject(ORG_IDENTITY_COMMANDS) private readonly commands: OrgIdentityCommands,
    // India Billing — the billing region store (SubscriptionModule). Unbound: US only (fail closed).
    @Optional() private readonly billingRegions?: BillingRegionService,
  ) {}

  /** Whether a non-US country sells to BUSINESS now (fail closed). */
  private async businessCountryOpen(country: string | null): Promise<boolean> {
    if (country === null || this.billingRegions === undefined || this.billingRegions === null) return false;
    try {
      return (await this.billingRegions.sellable(country, 'BUSINESS')).ok;
    } catch (e) {
      this.log.warn(`billing region lookup failed for ${country}: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  async eligibleProfile(tenant_id: string): Promise<{ profile: OrganizationBillingProfile } | { refused: OrganizationProfileRefusal }> {
    const t = await this.org.tenant({ tenant_id });
    if (t === null) return { refused: 'organization_profile_incomplete' };
    const p = { legal_name: t.legal_name, ...t.profile };
    const country = p.country_code?.trim().toUpperCase() ?? null;
    const open = country !== null && country !== '' && country !== BILLING_REGION_US ? await this.businessCountryOpen(country) : false;
    const refused = organizationProfileIneligibility(p, (c) => c === country && open);
    if (refused !== null) return { refused };
    // organizationProfileIneligibility guarantees every required field below is present.
    const v = (x: string | null): string => (x ?? '').trim();
    return {
      profile: {
        legal_name: v(p.legal_name),
        billing_email: v(p.primary_contact_email),
        address: {
          line1: v(p.address_line1),
          line2: v(p.address_line2) === '' ? null : v(p.address_line2),
          city: v(p.city),
          state: v(p.state_province).toUpperCase(),
          postal_code: v(p.postal_code),
          country: v(p.country_code).toUpperCase(),
        },
      },
    };
  }

  async lockRegion(tenant_id: string, region?: string): Promise<void> {
    const r = region === undefined ? BILLING_REGION_US : region.trim().toUpperCase();
    // The org-service request id is this hold's own (the port carries none); an existing hold is kept.
    await this.commands.lockBillingRegion({ tenant_id, region: r, request_id: `sign-billing-region-lock-${tenant_id}` });
  }

  async domainAuthoritative(tenant_id: string): Promise<boolean> {
    try {
      return (await this.org.tenant({ tenant_id }))?.domain_authoritative === true;
    } catch (e) {
      this.log.warn(`domain claim lookup failed for ${tenant_id}: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }
}

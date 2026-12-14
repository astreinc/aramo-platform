import { Injectable } from '@nestjs/common';
import { IdentityRepository, TenantRepository } from '@aramo/identity';
import type { OrgTenantBrandingV1 } from '@aramo/org-connections';

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-3 — org-service
// owns tenant identity and branding, so it answers the organization-branding contract from the SAME
// reads the template fill-in used in-process before A1 (TenantRepository.findBrandingById, the
// tenant owner, the owner's display name). The fields are returned as stored; the name rule stays in
// the shared fill-in library. Null when the tenant is unknown (the controller answers 404).
@Injectable()
export class OrgTenantBrandingService {
  constructor(
    private readonly tenants: TenantRepository,
    private readonly identity: IdentityRepository,
  ) {}

  async forTenant(tenant_id: string): Promise<OrgTenantBrandingV1 | null> {
    const b = await this.tenants.findBrandingById(tenant_id);
    if (b === null) return null;
    const owner = await this.identity.findTenantOwner(tenant_id);
    const ownerUser = owner === null ? null : await this.identity.findUserById(owner.user_id);
    return {
      tenant_id,
      name: b.name,
      kind: b.kind,
      display_name: b.display_name,
      legal_name: b.legal_name,
      logo_url: b.logo_url,
      address_line1: b.address_line1,
      address_line2: b.address_line2,
      city: b.city,
      state_province: b.state_province,
      postal_code: b.postal_code,
      country_code: b.country_code,
      owner_display_name: ownerUser?.display_name ?? null,
    };
  }
}

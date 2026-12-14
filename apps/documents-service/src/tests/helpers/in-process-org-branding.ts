import type { TestingModuleBuilder } from '@nestjs/testing';
import { ORG_BRANDING_READER, type OrgBrandingReader } from '@aramo/documents-runtime';
import { IdentityRepository, TenantRepository } from '@aramo/identity';

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-3 — TEST-ONLY stand-in
// for org-service's organization-branding contract. documents-service reads branding only through
// ORG_BRANDING_READER (an HTTP client in production); an integration spec booting AppModule has no
// org-service, so this ONE helper binds the reader to the same reads org-service answers the contract
// with (OrgTenantBrandingService: findBrandingById + the tenant owner's display name) against the
// spec's own database. Production code never uses it (the A1-4 guard spec scans non-test sources).
export function inProcessOrgBranding(tenants: TenantRepository, identity: IdentityRepository): OrgBrandingReader {
  return {
    async read(tenant_id: string) {
      const b = await tenants.findBrandingById(tenant_id);
      if (b === null) return null;
      const owner = await identity.findTenantOwner(tenant_id);
      const user = owner === null ? null : await identity.findUserById(owner.user_id);
      return { tenant_id, ...b, owner_display_name: user?.display_name ?? null };
    },
  };
}

/** Binds ORG_BRANDING_READER to the in-process stand-in on an AppModule testing builder. */
export function withInProcessOrgBranding(builder: TestingModuleBuilder): TestingModuleBuilder {
  return builder.overrideProvider(ORG_BRANDING_READER).useFactory({
    factory: (tenants: TenantRepository, identity: IdentityRepository) => inProcessOrgBranding(tenants, identity),
    inject: [TenantRepository, IdentityRepository],
  });
}

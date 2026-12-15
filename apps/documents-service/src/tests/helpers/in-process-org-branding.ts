import { ModuleRef } from '@nestjs/core';
import type { TestingModuleBuilder } from '@nestjs/testing';
import {
  ORG_AUDIT_EVENT_WRITER,
  ORG_BRANDING_READER,
  ORG_TENANT_STATUS_READER,
  type OrgAuditEventWriter,
  type OrgBrandingReader,
  type OrgTenantStatusReader,
} from '@aramo/documents-runtime';
import {
  IdentityAuditRepository,
  IdentityRepository,
  TenantRepository,
  identityOwnerRef,
  withInProcessOrgIdentityDirectory,
  type ActorType,
  type EventType,
  type IdentityOwnerRef,
} from '@aramo/identity';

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

// Documents Amendment A3 (LOCKED) A3-9 / D-8 — TEST-ONLY stand-ins for org-service's tenant-status and
// organization audit-event operations, answered from the same stores org-service's OrgDirectoryService
// uses (TenantRepository.findById; IdentityAuditRepository.writeEvent, non-swallowing), so an AppModule
// spec keeps seeing tenant checks, the write freeze and Org Home audit rows exactly as before.
export function inProcessOrgTenantStatus(tenants: TenantRepository): OrgTenantStatusReader & {
  findLifecycleById(tenant_id: string): Promise<{ id: string; status: string; is_active: boolean } | null>;
} {
  return {
    async read(tenant_id: string) {
      const t = await tenants.findById(tenant_id);
      return t === null ? null : { tenant_id, kind: t.kind, status: t.status, is_active: t.is_active };
    },
    // The write freeze's 3-column read (write-freeze-tenant.ts may seed only those columns).
    findLifecycleById: (tenant_id: string) => tenants.findLifecycleById(tenant_id),
  };
}

export function inProcessOrgAudit(audit: IdentityAuditRepository): OrgAuditEventWriter {
  return {
    async write(e, requestId) {
      await audit.writeEvent({
        ...e,
        actor_type: e.actor_type as ActorType,
        event_type: e.event_type as EventType,
        ...(requestId !== undefined ? { requestId } : {}),
      });
    },
  };
}

/**
 * Binds ORG_BRANDING_READER (and, A3-9, the tenant-status reader and audit-event writer) to the in-process
 * stand-ins on an AppModule testing builder. The three tokens are declared in TemplateCapabilitiesModule,
 * which (A3-9) no longer imports the identity store; each stand-in resolves the identity owner's repositories
 * through identityOwnerRef (D-7(b) S6: documents-service imports no identity module in production).
 */
// D-7(b) (LOCKED) R-3 / S2 — also routes ORG_IDENTITY_DIRECTORY (the Sign Studio's memberships read) to
// the in-process owner reads (withInProcessOrgIdentityDirectory), so every AppModule spec gets it.
export function withInProcessOrgBranding(builder: TestingModuleBuilder): TestingModuleBuilder {
  // D-7(b) S6 — documents-service no longer imports IdentityCoreModule; identityOwnerRef resolves the owner's
  // repositories from a standalone owner context.
  const get = <T>(refs: IdentityOwnerRef, type: new (...args: never[]) => T): T => refs.get(type, { strict: false });
  return withInProcessOrgIdentityDirectory(builder)
    .overrideProvider(ORG_BRANDING_READER)
    .useFactory({
      factory: async (ref: ModuleRef): Promise<OrgBrandingReader> => {
        const refs = await identityOwnerRef(ref);
        return {
          read: (tenant_id) => inProcessOrgBranding(get(refs, TenantRepository), get(refs, IdentityRepository)).read(tenant_id),
        };
      },
      inject: [ModuleRef],
    })
    .overrideProvider(ORG_TENANT_STATUS_READER)
    .useFactory({
      factory: async (ref: ModuleRef) => {
        const refs = await identityOwnerRef(ref);
        return {
          read: (tenant_id: string) => inProcessOrgTenantStatus(get(refs, TenantRepository)).read(tenant_id),
          findLifecycleById: (tenant_id: string) => get(refs, TenantRepository).findLifecycleById(tenant_id),
        };
      },
      inject: [ModuleRef],
    })
    .overrideProvider(ORG_AUDIT_EVENT_WRITER)
    .useFactory({
      factory: async (ref: ModuleRef): Promise<OrgAuditEventWriter> => {
        const refs = await identityOwnerRef(ref);
        return { write: (e, requestId) => inProcessOrgAudit(get(refs, IdentityAuditRepository)).write(e, requestId) };
      },
      inject: [ModuleRef],
    });
}

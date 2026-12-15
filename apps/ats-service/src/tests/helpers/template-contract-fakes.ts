import { Logger } from '@nestjs/common';
import type { DocumentStoragePort } from '@aramo/ats-documents';
import type { TemplatesRepository, TemplateTenantLogoPort } from '@aramo/documents';
import type { LetterheadModel } from '@aramo/documents-rendering';
import {
  ApprovedTemplateService,
  approvedTemplateFromResponse,
  type OrgBrandingReader,
  type ResolvedRtrTemplate,
  type TemplateBranding,
} from '@aramo/documents-runtime';

import type { ApprovedRtrTemplate, ApprovedTemplateSource } from '../../rtr/documents-template.client.js';
import { RIGHT_TO_REPRESENT_TYPE_ID } from '../../rtr/rtr-constants.js';

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-2 / A1-3 — TEST-ONLY
// stand-ins for the two contracts the ATS RTR path now reads through (ONE shared helper for every RTR
// spec, per the engineering law — the behaviour is uniform):
//   - inProcessTemplateSource: documents-service's approved-template contract answered IN-PROCESS by
//     the same ApprovedTemplateService documents-service runs, over the spec's own templates repo /
//     storage / tenant-logo seam, then JSON round-tripped and decoded exactly as the HTTP client
//     decodes it — so a spec still proves the same resolution, letterhead and asset writes;
//   - inProcessOrgBranding: org-service's organization-branding contract answered from the spec's own
//     branding seam (structural; D-7(b) S7 — no identity lib import in ats-service specs);
//   - brandingReader / fixedTemplateSource: plain fakes for unit specs.
// ats-service PRODUCTION code never uses these (the A1-4 guard spec scans non-test sources only).

export interface CountingTemplateSource extends ApprovedTemplateSource {
  readonly calls: { approvedRtr: number; versionProvenance: number };
}

export function inProcessTemplateSource(templates: TemplatesRepository, storage: DocumentStoragePort, tenantLogo?: TemplateTenantLogoPort): CountingTemplateSource {
  const svc = new ApprovedTemplateService({ templates, storage, logger: new Logger('in-process-documents-service'), ...(tenantLogo !== undefined ? { tenantLogo } : {}) });
  const calls = { approvedRtr: 0, versionProvenance: 0 };
  return {
    calls,
    async approvedRtr(input) {
      calls.approvedRtr += 1;
      const answer = await svc.approved(
        { tenant_id: input.tenant_id, document_type_id: RIGHT_TO_REPRESENT_TYPE_ID, product: 'ats', client_id: input.client_id, letterhead: input.letterhead, actor_id: input.actor_id },
        input.requestId,
      );
      const decoded = approvedTemplateFromResponse(JSON.parse(JSON.stringify(answer)));
      if (decoded === null) throw new Error('in-process approved-template answer did not decode');
      return decoded;
    },
    async versionProvenance(input) {
      calls.versionProvenance += 1;
      const p = await svc.versionProvenance(input.tenant_id, input.template_version_id);
      return p === null ? null : { name: p.template_name, version_number: p.version_number };
    },
  };
}

/** A unit-spec source answering a fixed resolved template (or throwing a fixed refusal). */
export function fixedTemplateSource(answer: ResolvedRtrTemplate | Error | (() => ResolvedRtrTemplate), letterhead?: LetterheadModel): CountingTemplateSource {
  const calls = { approvedRtr: 0, versionProvenance: 0 };
  return {
    calls,
    async approvedRtr(): Promise<ApprovedRtrTemplate> {
      calls.approvedRtr += 1;
      if (answer instanceof Error) throw answer;
      return { template: typeof answer === 'function' ? answer() : answer, letterhead };
    },
    async versionProvenance() {
      calls.versionProvenance += 1;
      return null;
    },
  };
}

type BrandingProfile = Partial<TemplateBranding> & { name: string };

/** A unit-spec OrgBrandingReader answering a fixed profile (null = no organization on record). */
export function brandingReader(profile: BrandingProfile | null, opts: { owner_display_name?: string | null; onRead?: () => void } = {}): OrgBrandingReader {
  return {
    async read(tenant_id: string) {
      opts.onRead?.();
      if (profile === null) return null;
      return {
        tenant_id,
        kind: 'BUSINESS',
        display_name: null,
        legal_name: null,
        logo_url: null,
        address_line1: null,
        address_line2: null,
        city: null,
        state_province: null,
        postal_code: null,
        country_code: null,
        owner_display_name: opts.owner_display_name ?? null,
        ...profile,
      };
    },
  };
}

/** The tenant branding facts a spec seeds (the shape org-service's branding answer is built from). */
type SeededBranding = Omit<NonNullable<Awaited<ReturnType<OrgBrandingReader['read']>>>, 'tenant_id' | 'owner_display_name'>;

/** The spec's branding seam (structural). */
export interface SeededBrandingSource {
  findBrandingById(tenant_id: string): Promise<SeededBranding | null>;
}

/** The spec's owner-name seam (structural). */
export interface SeededOwnerSource {
  findTenantOwner(tenant_id: string): Promise<{ user_id: string } | null>;
  findUserById(user_id: string): Promise<{ display_name: string | null } | null>;
}

/** org-service's branding contract answered from the spec's own seeded branding (integration specs). */
export function inProcessOrgBranding(tenants: SeededBrandingSource, identity?: SeededOwnerSource): OrgBrandingReader {
  return {
    async read(tenant_id: string) {
      const b = await tenants.findBrandingById(tenant_id);
      if (b === null) return null;
      const owner = identity === undefined ? null : await identity.findTenantOwner(tenant_id);
      const user = owner === null || identity === undefined ? null : await identity.findUserById(owner.user_id);
      return { tenant_id, ...b, owner_display_name: user?.display_name ?? null };
    },
  };
}

import { type Logger } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { type DocumentStoragePort, type TemplatesRepository, type TemplateTenantLogoPort } from '@aramo/documents';
import {
  type ApprovedTemplateRequestV1,
  type ApprovedTemplateResponseV1,
  type TemplateVersionProvenanceV1,
} from '@aramo/documents-contracts';
import { type LetterheadModel } from '@aramo/documents-rendering';
import { isHtmlContent } from '@aramo/template-html';

import { captureTenantLetterhead, loadLetterhead } from './rtr-template-letterhead.js';
import { RtrTemplateResolverService } from './rtr-template-resolver.service.js';

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-2 — the documents-
// service side of the ONE approved-template contract. It resolves the approved version exactly as
// the product resolved it in-process before A1 (RtrTemplateResolverService.resolveActive: client →
// tenant → Aramo default, product-tagged, every fail-closed code unchanged) and, when asked, builds
// the letterhead exactly as the send path built it:
//   - Aramo (PLATFORM) default → the tenant's CURRENT profile logo captured into a per-render tenant
//     TemplateAsset (created_by = actor_id); a logo that cannot be captured ⇒ no letterhead;
//   - TENANT template whose content names a logo → the version's FROZEN logo, sha-verified;
//   - otherwise none.
// It fills nothing: no product data reaches documents-service (A1-1). The letterhead name is left to
// the product (organization-branding contract, A1-3).
//
// Runs in documents-service (production). It lives in @aramo/documents-runtime so the ATS's own
// integration specs can stand in for documents-service in-process; ats-service production code never
// uses it (the A1-4 direct-read guard spec pins that).

export interface ApprovedTemplateDeps {
  readonly templates: TemplatesRepository;
  readonly storage: DocumentStoragePort;
  readonly tenantLogo?: TemplateTenantLogoPort;
  readonly logger: Logger;
}

export class ApprovedTemplateService {
  private readonly resolver: RtrTemplateResolverService;

  constructor(private readonly d: ApprovedTemplateDeps) {
    this.resolver = new RtrTemplateResolverService(d.templates);
  }

  async approved(input: ApprovedTemplateRequestV1, requestId: string): Promise<ApprovedTemplateResponseV1> {
    const resolved = await this.resolver.resolveActive({
      tenant_id: input.tenant_id,
      client_id: input.client_id,
      requestId,
      document_type_id: input.document_type_id,
      product: input.product,
    });
    let letterhead: LetterheadModel | undefined;
    if (input.letterhead) {
      if (input.actor_id === null) {
        throw new AramoError('VALIDATION_ERROR', 'actor_id is required when a letterhead is asked for', 400, {
          requestId,
          details: { reason: 'actor_required', field: 'actor_id' },
        });
      }
      letterhead =
        resolved.owner_scope === 'PLATFORM'
          ? await captureTenantLetterhead(
              { templates: this.d.templates, storage: this.d.storage, logger: this.d.logger, ...(this.d.tenantLogo !== undefined ? { tenantLogo: this.d.tenantLogo } : {}) },
              input.tenant_id,
              input.actor_id,
              requestId,
            )
          : isHtmlContent(resolved.content) && resolved.content.logo
            ? await loadLetterhead({ templates: this.d.templates, storage: this.d.storage }, input.tenant_id, resolved.content.logo, requestId)
            : undefined;
    }
    return {
      template_id: resolved.template_id,
      template_version_id: resolved.template_version_id,
      template_name: resolved.template_name,
      version_number: resolved.version_number,
      render_schema_version: resolved.render_schema_version,
      content: resolved.content as unknown as Record<string, unknown>,
      owner_scope: resolved.owner_scope,
      source: resolved.source,
      letterhead:
        letterhead === undefined
          ? null
          : {
              image_base64: Buffer.from(letterhead.image_bytes).toString('base64'),
              image_format: letterhead.image_format,
              image_sha256: letterhead.image_sha256,
            },
    };
  }

  // The provenance of a version a product pinned earlier — owner-aware (a tenant document may pin an
  // Aramo default version). Null when the version or its template is not on record for the tenant.
  async versionProvenance(tenant_id: string, template_version_id: string): Promise<TemplateVersionProvenanceV1 | null> {
    const version = await this.d.templates.findVersionByIdOwnerAware(tenant_id, template_version_id);
    if (version === null) return null;
    const template = await this.d.templates.findTemplateByIdOwnerAware(tenant_id, version.template_id);
    if (template === null) return null;
    return { template_id: template.id, template_name: template.name, version_number: version.version_number };
  }
}

import { type Logger } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { type DocumentStoragePort, type TemplatesRepository, type TemplateTenantLogoPort } from '@aramo/documents';
import {
  type ApprovedTemplateDetailsV1,
  type ApprovedTemplateProduct,
  type ApprovedTemplateRequestV1,
  type ApprovedTemplateResponseV1,
  type TemplateVersionProvenanceV1,
} from '@aramo/documents-contracts';
import { type LetterheadModel } from '@aramo/documents-rendering';
import { isHtmlContent } from '@aramo/template-html';
import { type ResolvedRtrTemplate } from '@aramo/template-fill';

import { loadLetterhead, previewTenantLetterhead } from './rtr-template-letterhead.js';
import { RtrTemplateResolverService } from './rtr-template-resolver.service.js';

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-2 — the documents-
// service side of the ONE approved-template contract. It resolves the approved version exactly as
// the product resolved it in-process before A1 (RtrTemplateResolverService.resolveActive: client →
// tenant → Aramo default, product-tagged, every fail-closed code unchanged) and, when asked, builds
// the letterhead:
//   - Aramo (PLATFORM) default → the tenant's CURRENT profile logo (A2-2: read and checked exactly as
//     the capture did, returned WITHOUT storing it — no TemplateAsset, no S3 object); a logo that
//     cannot be read ⇒ no letterhead;
//   - TENANT template whose content names a logo → the version's FROZEN logo, sha-verified;
//   - otherwise none.
//
// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-1 / A2-2 — the call
// is READ-ONLY. `template_id` (the user's chosen template) and the `details` of the answer come from
// the documents-service extension (ApprovedTemplateExtensionPort: the product's own template list,
// the type's catalog, the version's fields, a fixed form's PDF). Without the extension (an in-process
// stand-in) the answer carries no details and a chosen template reads as not found.
//
// A2-2 check — the ATS frozen RTR revision never referenced the per-render logo asset: its
// render_manifest keeps the letterhead's image_sha256 / format / name only (manifestProjection) and
// the logo bytes are embedded in the PDF itself. So the ATS's frozen copy and its bytes are unchanged.
// It fills nothing: no product data reaches documents-service (A1-1). The letterhead name is left to
// the product (organization-branding contract, A1-3).
//
// Runs in documents-service (production). It lives in @aramo/documents-runtime so the ATS's own
// integration specs can stand in for documents-service in-process; ats-service production code never
// uses it (the A1-4 direct-read guard spec pins that).

/** A2-1 — the documents-service extension of the contract (the product list, catalog, fields, forms). */
export interface ApprovedTemplateExtensionPort {
  /** The product's chosen template — one its template list offers now — or 404 TEMPLATE_NOT_FOUND. */
  choose(input: {
    tenant_id: string;
    template_id: string;
    document_type_id: string | null;
    client_id: string | null;
    product: ApprovedTemplateProduct;
    requestId: string;
  }): Promise<
    | { kind: 'EDITABLE'; resolved: ResolvedRtrTemplate; document_type: { id: string; key: string; name: string } }
    | { kind: 'FIXED_FORM'; response: ApprovedTemplateResponseV1 }
  >;
  /** The details of an editable version (its type's catalog, its field definitions). */
  editableDetails(input: { tenant_id: string; resolved: ResolvedRtrTemplate; document_type_id: string; requestId: string }): Promise<ApprovedTemplateDetailsV1>;
}

export interface ApprovedTemplateDeps {
  readonly templates: TemplatesRepository;
  readonly storage: DocumentStoragePort;
  readonly tenantLogo?: TemplateTenantLogoPort;
  readonly logger: Logger;
  readonly extension?: ApprovedTemplateExtensionPort;
}

export class ApprovedTemplateService {
  private readonly resolver: RtrTemplateResolverService;

  constructor(private readonly d: ApprovedTemplateDeps) {
    this.resolver = new RtrTemplateResolverService(d.templates);
  }

  async approved(input: ApprovedTemplateRequestV1, requestId: string): Promise<ApprovedTemplateResponseV1> {
    let resolved: ResolvedRtrTemplate;
    let document_type_id: string;
    let documentLabel: string | undefined;
    if (input.template_id !== undefined) {
      // A2-1 — the user's chosen ACTIVE template (one the product's list offers now).
      if (this.d.extension === undefined) {
        throw new AramoError('TEMPLATE_NOT_FOUND', `template ${input.template_id} is not available to this organization`, 404, {
          requestId,
          details: { reason: 'not_a_usable_template' },
        });
      }
      const chosen = await this.d.extension.choose({
        tenant_id: input.tenant_id,
        template_id: input.template_id,
        document_type_id: input.document_type_id,
        client_id: input.client_id,
        product: input.product,
        requestId,
      });
      if (chosen.kind === 'FIXED_FORM') return chosen.response; // the official PDF: no letterhead
      resolved = chosen.resolved;
      document_type_id = chosen.document_type.id;
      documentLabel = chosen.document_type.name;
    } else {
      if (input.document_type_id === null) {
        throw new AramoError('VALIDATION_ERROR', 'document_type_id is required without template_id', 400, {
          requestId,
          details: { reason: 'document_type_required', field: 'document_type_id' },
        });
      }
      document_type_id = input.document_type_id;
      resolved = await this.resolver.resolveActive({
        tenant_id: input.tenant_id,
        client_id: input.client_id,
        requestId,
        document_type_id,
        product: input.product,
      });
    }
    let letterhead: LetterheadModel | undefined;
    if (input.letterhead) {
      if (input.actor_id === null) {
        throw new AramoError('VALIDATION_ERROR', 'actor_id is required when a letterhead is asked for', 400, {
          requestId,
          details: { reason: 'actor_required', field: 'actor_id' },
        });
      }
      // A2-2 — read-only: an Aramo default's tenant logo is read and checked, never stored.
      letterhead =
        resolved.owner_scope === 'PLATFORM'
          ? await previewTenantLetterhead({ logger: this.d.logger, ...(this.d.tenantLogo !== undefined ? { tenantLogo: this.d.tenantLogo } : {}) }, input.tenant_id, requestId)
          : isHtmlContent(resolved.content) && resolved.content.logo
            ? await loadLetterhead({ templates: this.d.templates, storage: this.d.storage }, input.tenant_id, resolved.content.logo, requestId, ...(documentLabel !== undefined ? [documentLabel] : []))
            : undefined;
    }
    const details = this.d.extension === undefined ? undefined : await this.d.extension.editableDetails({ tenant_id: input.tenant_id, resolved, document_type_id, requestId });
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
      ...(details !== undefined ? { details } : {}),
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

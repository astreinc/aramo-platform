import { Inject, Injectable } from '@nestjs/common';
import { type OrgTenantBrandingV1 } from '@aramo/org-connections';
import { DOCUMENT_RENDERING_PORT, type DocumentRenderingPort } from '@aramo/documents-rendering';
import { type SignTemplateListResponse, type SignTemplatePreviewResponse } from '@aramo/documents-contracts';
import {
  ORG_BRANDING_READER,
  TemplateFill,
  TemplateProvidedBindingService,
  fillListedVariables,
  organizationValuesOf,
  type FilledTemplateDocument,
  type OrgBrandingReader,
} from '@aramo/template-fill';

import {
  DOCUMENT_TEMPLATES_CONTRACT,
  type DocumentTemplatesContract,
  type DocumentTemplatesPort,
} from '../document-templates-http.adapter.js';

import { personalWorkspaceLabel } from './sender-context.service.js';

// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-3 / A2-5 — Aramo
// Sign fills its own templates. The template comes from documents-service's ONE approved-template
// contract (DocumentTemplatesHttpAdapter.approved, aramo-sign-s2s-v1); the organization details from
// org-service's organization-branding contract (ORG_BRANDING_READER → OrgBrandingHttpClient,
// aramo-org-s2s-v1); the fill-in is the shared @aramo/template-fill code documents-service ran before
// (TemplateFill: bindProvided, the sample preview, fixed-form stamping), rendered with the
// PdfLibDocumentRenderingAdapter sign-service already binds. No Sign value leaves Sign (D-3), and
// nothing is written here: SenderTemplatesService stores the "Use" PDF as an OWNED
// sign.EnvelopeDocument (A2-4).
//
// The Personal workspace label of a preview header is the organization-branding contract's owner name
// (personalWorkspaceLabel), never an identity read (A2-5). Either service being down fails closed with
// its 503 (DOCUMENTS_SERVICE_UNAVAILABLE / ORG_SERVICE_UNAVAILABLE): nothing is created or sent.

/** One organization-branding read per request (values, letterhead name and header share it). */
function memoReader(reader: OrgBrandingReader): OrgBrandingReader {
  const cache = new Map<string, Promise<OrgTenantBrandingV1 | null>>();
  return {
    read(tenant_id: string, requestId?: string) {
      let p = cache.get(tenant_id);
      if (p === undefined) {
        p = reader.read(tenant_id, requestId);
        cache.set(tenant_id, p);
      }
      return p;
    },
  };
}

@Injectable()
export class SignTemplateFillService implements DocumentTemplatesPort {
  constructor(
    @Inject(DOCUMENT_TEMPLATES_CONTRACT) private readonly documents: DocumentTemplatesContract,
    @Inject(ORG_BRANDING_READER) private readonly branding: OrgBrandingReader,
    @Inject(DOCUMENT_RENDERING_PORT) private readonly renderer: DocumentRenderingPort,
  ) {}

  async list(input: { tenant_id: string; requestId: string; organization_values?: boolean }): Promise<SignTemplateListResponse> {
    const out = await this.documents.list({ tenant_id: input.tenant_id, requestId: input.requestId });
    if (input.organization_values === false) return out;
    // A2-5 — documents-service lists the variable keys only; the organization values come from branding.
    const org = organizationValuesOf(await this.branding.read(input.tenant_id, input.requestId));
    return { ...out, items: out.items.map((t) => ({ ...t, variables: fillListedVariables(t.variables, org) })) };
  }

  async preview(input: {
    tenant_id: string;
    template_id: string;
    values: Readonly<Record<string, string>>;
    include_pdf: boolean;
    actor_id: string;
    requestId: string;
  }): Promise<SignTemplatePreviewResponse> {
    // FIXED-PREVIEW-1 A1-1 — the letterhead is read only for the PDF (read-only on documents-service, A2-2).
    const approved = await this.documents.approved({ tenant_id: input.tenant_id, template_id: input.template_id, letterhead: input.include_pdf, actor_id: input.actor_id, requestId: input.requestId });
    const reader = memoReader(this.branding);
    const brand = await reader.read(input.tenant_id, input.requestId);
    const org = organizationValuesOf(brand);
    // TEMPLATES-PARITY-1 item 5 (L-2) — a PERSONAL account's header is its Personal workspace label.
    const organization_name = brand?.kind === 'PERSONAL' ? personalWorkspaceLabel(brand.owner_display_name) : (org.get('organization.name') ?? null);
    return this.fill(reader).preview({
      approved,
      values: input.values,
      include_pdf: input.include_pdf,
      org,
      letterhead: { organization_name, logo_available: (brand?.logo_url ?? '').trim().length > 0 },
      tenant_id: input.tenant_id,
      requestId: input.requestId,
    });
  }

  async render(input: { tenant_id: string; template_id: string; values: Readonly<Record<string, string>>; actor_id: string; requestId: string }): Promise<FilledTemplateDocument> {
    const approved = await this.documents.approved({ tenant_id: input.tenant_id, template_id: input.template_id, letterhead: true, actor_id: input.actor_id, requestId: input.requestId });
    const reader = memoReader(this.branding);
    const org = organizationValuesOf(await reader.read(input.tenant_id, input.requestId));
    return this.fill(reader).render({ approved, values: input.values, org, tenant_id: input.tenant_id, requestId: input.requestId });
  }

  private fill(reader: OrgBrandingReader): TemplateFill {
    return new TemplateFill({ binding: new TemplateProvidedBindingService(reader), renderer: this.renderer });
  }
}

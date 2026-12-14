import { createHash } from 'node:crypto';

import { AramoError } from '@aramo/common';
import { FIXED_FORM_SCHEMA_V1, FixedFormsRepository, TemplatesRepository, type PublishedFixedForm } from '@aramo/documents';
import {
  type ApprovedTemplateResponseV1,
  type SignTemplateSigning,
  type SignTemplateSummary,
  type SignTemplateVariable,
} from '@aramo/documents-contracts';
import { fixedFormTemplateKeys, variableClassOf } from '@aramo/template-fill';

import { FixedFormService, fixedFormContentOf, fixedFormSigningOf } from './fixed-form.service.js';
import { approvedFieldOf } from './sign-template-library.service.js';

// TEMPLATE-PRODUCT-1 (Implementation Directive v1.0 LOCKED) §7.4 — Aramo fixed legal forms in
// Aramo Sign, plugged into SignTemplateLibraryService at the TP-4 seam (list / preview /
// render). Called only over the signed service-to-service channel; sign-service never touches
// the documents schema.
//
//   list    — every published fixed form tagged `sign` that the tenant has not hidden
//             (TenantTemplateVisibility, default shown). template_kind FIXED_FORM, owner
//             PLATFORM, resolution AVAILABLE (a fixed form is never "the default" of a type).
//   approved — Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-1:
//             the approved-template contract's answer for a chosen fixed form — the stored official
//             PDF (sha256-verified read), its title, roles, field map and the variable catalog of
//             its type. Read-only. Aramo Sign prints the prefilled values and stores the PDF ITSELF
//             (A2-3 / A2-4); the former preview / render (and the frozen `documents` revision they
//             wrote) are removed (A2-6).

export interface SignFixedFormsDeps {
  forms: FixedFormsRepository;
  service: FixedFormService;
  templates: TemplatesRepository;
}

export class SignFixedFormsService {
  constructor(private readonly d: SignFixedFormsDeps) {}

  /** The visible fixed forms tagged `sign` for a tenant (published, not hidden). */
  private async visible(tenant_id: string, template_id?: string): Promise<PublishedFixedForm[]> {
    const forms = await this.d.forms.listPublishedFixedForms({ now: new Date(), products: ['sign'], ...(template_id !== undefined ? { template_id } : {}) });
    const typesTaggedSign = new Set((await this.d.forms.listFixedFormTypes('sign')).map((t) => t.id));
    const visibility = await this.d.forms.visibilityFor(tenant_id);
    return forms.filter((f) => typesTaggedSign.has(f.type.id) && visibility.get(f.template.id) !== true);
  }

  /** Whether a template id is an Aramo fixed form (any state) — the library delegates it here. */
  async handles(template_id: string): Promise<boolean> {
    const t = await this.d.forms.getPlatformTemplate(template_id).catch(() => null);
    return t !== null && (await this.d.forms.isFixedFormType(t.document_type_id));
  }

  async list(tenant_id: string): Promise<SignTemplateSummary[]> {
    const out: SignTemplateSummary[] = [];
    for (const f of await this.visible(tenant_id)) out.push(await this.summary(f));
    return out;
  }

  /** A2-1 — the approved-template answer for a chosen fixed form (read-only; 404 when not usable now). */
  async approved(input: { tenant_id: string; template_id: string; requestId: string }): Promise<ApprovedTemplateResponseV1> {
    const f = await this.usable(input.tenant_id, input.template_id, input.requestId);
    const { content } = fixedFormContentOf(f.version.field_schema, f.template.name);
    if (content.pdf === null) {
      throw new AramoError('TEMPLATE_NOT_FOUND', `template ${input.template_id} is not available to this organization`, 404, { requestId: input.requestId, details: { reason: 'pdf_missing' } });
    }
    const pdf = await this.d.service.readPdf(content.pdf, input.requestId);
    const fields = await this.d.templates.listFieldDefinitionsOwnerAware(input.tenant_id, f.version.id);
    const catalog = await this.d.service.allowedVariables(f.type.id);
    return {
      template_id: f.template.id,
      template_version_id: f.version.id,
      template_name: f.template.name,
      version_number: f.version.version_number,
      render_schema_version: FIXED_FORM_SCHEMA_V1,
      content: (f.version.field_schema ?? {}) as Record<string, unknown>,
      owner_scope: 'PLATFORM',
      source: 'PLATFORM_DEFAULT',
      letterhead: null,
      details: {
        template_kind: 'FIXED_FORM',
        document_type: { id: f.type.id, key: f.type.key, name: f.type.name },
        variable_catalog: catalog.map((v) => ({ key: v.key, label: v.label, group: v.group, sample: v.sample_value ?? '', classification: variableClassOf(v.key) })),
        unresolvable_keys: [],
        field_definitions: fields.map((x) => approvedFieldOf(x)),
        fixed_form: {
          title: content.title,
          pdf_base64: Buffer.from(pdf).toString('base64'),
          pdf_sha256: createHash('sha256').update(pdf).digest('hex'),
          signing: this.signing(f),
        },
      },
    };
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  private async usable(tenant_id: string, template_id: string, requestId: string): Promise<PublishedFixedForm> {
    const f = (await this.visible(tenant_id, template_id))[0];
    if (f === undefined) {
      throw new AramoError('TEMPLATE_NOT_FOUND', `template ${template_id} is not available to this organization`, 404, {
        requestId,
        details: { reason: 'not_a_usable_template' },
      });
    }
    return f;
  }

  private signing(f: PublishedFixedForm): SignTemplateSigning | null {
    const s = fixedFormSigningOf(f.version.field_schema);
    return s === null ? null : { roles: s.roles.map((r) => ({ ...r })), routing_mode: s.routing_mode };
  }

  private async summary(f: PublishedFixedForm): Promise<SignTemplateSummary> {
    const signing = this.signing(f);
    return {
      template_id: f.template.id,
      name: f.template.name,
      description: f.template.description,
      document_type: { id: f.type.id, key: f.type.key, name: f.type.name },
      owner_scope: 'PLATFORM',
      resolution: 'AVAILABLE',
      is_default: false,
      version_id: f.version.id,
      version_number: f.version.version_number,
      updated_at: (f.version.activated_at ?? f.template.updated_at).toISOString(),
      variables: await this.variables(f),
      category: f.type.name,
      signer_role_count: signing === null ? 1 : signing.roles.filter((r) => r.kind === 'SIGNER').length,
      cc_role_count: signing === null ? 0 : signing.roles.filter((r) => r.kind === 'CC').length,
      document_count: 1,
      routing_mode: signing?.routing_mode ?? 'PARALLEL',
      signing,
      template_kind: 'FIXED_FORM',
    };
  }

  // A2-5 — the variable KEYS of the prefilled text fields (field order) with label, group and the
  // catalog classification as `source`; never an organization value (Sign fills those from the
  // organization-branding contract), so `value` is always null here.
  private async variables(f: PublishedFixedForm): Promise<SignTemplateVariable[]> {
    const keys = fixedFormTemplateKeys(await this.d.forms.listFields(f.version.id));
    if (keys.length === 0) return [];
    const catalog = new Map((await this.d.service.allowedVariables(f.type.id)).map((v) => [v.key, v]));
    return keys.map((key) => {
      const c = catalog.get(key);
      return { key, label: c?.label ?? key, group: c?.group ?? '', source: variableClassOf(key), value: null };
    });
  }
}

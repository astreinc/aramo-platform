import { Injectable, Logger } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import {
  DocumentIdempotencyConflictError,
  DocumentIdempotencyService,
  DocumentsRepository,
  RenderService,
  TemplatesRepository,
  inlineRowOf,
  type DocumentStoragePort,
  type TemplateCapabilitiesPort,
  type TemplateTenantLogoPort,
} from '@aramo/documents';
import {
  type SignTemplateFieldDefinition,
  type SignTemplateInlineField,
  type SignTemplateListResponse,
  type SignTemplatePreviewResponse,
  type SignTemplateRenderResponse,
  type SignTemplateSignatureField,
  type SignTemplateSigning,
  type SignTemplateSummary,
  type SignTemplateVariable,
} from '@aramo/documents-contracts';
import { type LetterheadModel } from '@aramo/documents-rendering';
import { type TenantRepository } from '@aramo/identity';
import { allowsInlineFields, isHtmlContentVersion } from '@aramo/template-content';
import { isHtmlContent, parseSigningConfig, signerRoles, type RtrTemplateContent } from '@aramo/template-html';
import {
  captureTenantLetterhead,
  loadLetterhead,
  previewTenantLetterhead,
  type OrgBrandingReader,
  type ResolvedRtrTemplate,
  type RtrTemplateResolverService,
} from '@aramo/documents-runtime';

import { organizationValuesOf, type TemplateProvidedBindingService } from '../template-engine/template-provided-binding.service.js';

import { type SignFixedFormsService } from './sign-fixed-forms.service.js';

// DOC-TEMPLATE-LIB-1 T-5 — Implementation Directive v1.0 (LOCKED) §7 (ADR-0034 D6, D7, D8,
// D12; Conforming Amendment #9). The Documents side of "start an Aramo Sign envelope from a
// template". Called ONLY by sign-service over the signed service-to-service channel
// (DocumentsEsignTemplatesController); sign-service never touches the documents schema —
// the Document + frozen DocumentRevision are written HERE, by apps/ats-service.
//
//   list    — Amendment M-A6 (LOCKED) §3.1 amends ADR-0034 D6 for Sign listing ONLY:
//             per Sign-usable document type, EVERY ACTIVE template the tenant may use
//             (its own TENANT templates + the Aramo defaults it adopted), and the user
//             chooses. The template the automatic per-type resolution picks (client →
//             tenant → grandfathered default) is flagged is_default; that resolution —
//             used by ATS and every flow that never asks the user — is unchanged.
//             sign.templates gating is unchanged (sign-service). TEMPLATE-PRODUCT-1 §6.3 —
//             product tags are ENFORCED: list, preview and render offer only templates
//             tagged `sign` (the automatic choice resolves over sign-tagged templates).
//   preview — a usable template's current version with the tenant's branding values
//             and the sender's values; samples for the rest. Writes nothing.
//   render  — binds the tenant-profile values + the sender's values (Sign has no ATS
//             context: every talent / requisition / client / recruiter value is sender-
//             filled), applies the tenant letterhead to an Aramo default, and freezes a
//             Document + DocumentRevision pinned to the EXACT template_version_id. Returns
//             the CORE_REF document_revision_ref the envelope references.
//
// TEMPLATE-PRODUCT-1 §5.4 — renderable = every configured EDITABLE document type tagged
// `sign` (the one content contract rtr-html-v1, §5.2; rtr-generated-v1 read-compatible for
// old RTR rows), decided from data (TemplateCapabilitiesPort.isConfigurable, §5.1). Each type
// is resolved per document type through the shared resolver / binding / letterhead modules
// (generalised, not duplicated, §5.6). Values the organization profile does not supply are
// sender-filled (unchanged). Fixed forms tagged `sign` join in TP-6 (§7.4) — see
// renderableTypes().

// Variables whose value is the tenant's own profile (ORGANIZATION when on record).
const ORGANIZATION_KEYS = new Set([
  'organization.name',
  'organization.address_line1',
  'organization.address_line2',
  'organization.city',
  'organization.region',
  'organization.postal_code',
  'organization.country',
  'recruiting_company.name',
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_VALUE_LENGTH = 2000;
const MAX_VALUES = 100;

function invalid(message: string, requestId: string, details: Record<string, unknown>): AramoError {
  return new AramoError('VALIDATION_ERROR', message, 422, { requestId, details });
}

export interface SignTemplateLibraryDeps {
  templates: TemplatesRepository;
  documents: DocumentsRepository;
  render: RenderService;
  idempotency: DocumentIdempotencyService;
  storage: DocumentStoragePort;
  resolver: RtrTemplateResolverService;
  binding: TemplateProvidedBindingService;
  // The tenant existence check only (assertTenant). Branding is read through `branding`.
  tenants: TenantRepository;
  // Amendment A1-3 — org-service's organization-branding contract (letterhead / organization values).
  branding: OrgBrandingReader;
  caps?: TemplateCapabilitiesPort;
  tenantLogo?: TemplateTenantLogoPort;
  // TEMPLATE-PRODUCT-1 §7.4 — Aramo fixed forms tagged `sign` (their own PDF path).
  fixedForms?: SignFixedFormsService;
}

@Injectable()
export class SignTemplateLibraryService {
  private readonly logger = new Logger(SignTemplateLibraryService.name);

  constructor(private readonly d: SignTemplateLibraryDeps) {}

  async list(input: { tenant_id: string; client_id: string | null; requestId: string }): Promise<SignTemplateListResponse> {
    await this.assertTenant(input.tenant_id, input.requestId);
    const items: SignTemplateSummary[] = [];
    const unavailable: { document_type_id: string; reason: string }[] = [];
    // TEMPLATE-SYNC-1 S-3 / S-11 — the server-computed master of each adopted copy (one read).
    const masters = await this.d.templates.masterViewsForTenant(input.tenant_id);
    for (const type of await this.renderableTypes()) {
      // The automatic per-type choice (unchanged) — only to flag is_default / resolution.
      let auto: ResolvedRtrTemplate | null = null;
      let autoError: string | null = null;
      try {
        auto = await this.d.resolver.resolveActive({
          tenant_id: input.tenant_id,
          client_id: input.client_id,
          requestId: input.requestId,
          document_type_id: type.id,
          product: 'sign',
        });
      } catch (e) {
        if (!(e instanceof AramoError)) throw e;
        if (e.code !== 'RTR_TEMPLATE_NOT_CONFIGURED') autoError = e.code;
      }
      const usable = await this.usableTemplates(input.tenant_id, type, input.client_id, auto, input.requestId);
      for (const resolved of usable) {
        const summary = await this.summary(input.tenant_id, type, resolved, auto, input.requestId);
        items.push({ ...summary, master: resolved.owner_scope === 'TENANT' ? (masters.get(resolved.template_id) ?? null) : null });
      }
      // Nothing usable for the type and its configuration needs a choice / is broken:
      // reported, never silently swapped (ADR-0034 D10).
      if (usable.length === 0 && autoError !== null) unavailable.push({ document_type_id: type.id, reason: autoError });
    }
    // TEMPLATE-PRODUCT-1 §7.4 — the visible Aramo fixed forms tagged `sign` (TP-4 seam).
    if (this.d.fixedForms !== undefined) items.push(...(await this.d.fixedForms.list(input.tenant_id)));
    return { items, unavailable };
  }

  async preview(input: {
    tenant_id: string;
    template_id: string;
    values: Readonly<Record<string, string>>;
    // FIXED-PREVIEW-1 A1-1 — also render the PDF (the app's preview); a fixed form always does.
    include_pdf?: boolean;
    requestId: string;
  }): Promise<SignTemplatePreviewResponse> {
    await this.assertTenant(input.tenant_id, input.requestId);
    if (await this.isFixedForm(input.template_id)) return this.d.fixedForms!.preview(input);
    const { resolved, type } = await this.resolveTemplate(input.tenant_id, input.template_id, null, input.requestId);
    const variables = await this.variables(input.tenant_id, type.id, resolved, input.requestId);
    const sender = this.senderValues(variables, input.values, input.requestId);
    const caps = this.d.caps;
    if (caps === undefined) throw new AramoError('TEMPLATE_NOT_FOUND', 'template previews are not available', 404, { requestId: input.requestId });
    const version = await this.d.templates.findVersionByIdOwnerAware(input.tenant_id, resolved.template_version_id);
    if (version === null) throw new AramoError('TEMPLATE_VERSION_NOT_FOUND', 'template version not found', 404, { requestId: input.requestId });
    const overrides: Record<string, string> = {};
    for (const v of variables) if (v.source === 'ORGANIZATION' && v.value !== null) overrides[v.key] = v.value;
    for (const [k, v] of sender) overrides[k] = v;
    const preview = await caps.renderSamplePreview({
      document_type_id: type.id,
      field_schema: version.field_schema,
      render_schema_version: version.render_schema_version,
      requestId: input.requestId,
      sample_overrides: overrides,
    });
    // Amendment A1-3 — one organization-branding read for the organization values and the logo flag.
    const brand = await this.d.branding.read(input.tenant_id, input.requestId);
    const orgValues = organizationValuesOf(brand);
    return {
      template_id: resolved.template_id,
      version_id: resolved.template_version_id,
      version_number: resolved.version_number,
      title: preview.title,
      blocks: preview.blocks.map((b) => ({ type: b.type, text: b.text })),
      html: preview.html ?? null,
      letterhead: {
        organization_name: orgValues.get('organization.name') ?? null,
        logo_available: (brand?.logo_url ?? '').trim().length > 0,
      },
      variables,
      signing: signingOf(resolved.content),
      // FIXED-PREVIEW-1 FP-1 / A1-1 — an editable template's PDF only when asked for.
      pdf_base64: input.include_pdf === true ? await this.previewPdf(input.tenant_id, resolved, type.name, preview.sample_values ?? [], input.requestId) : null,
    };
  }

  /**
   * FIXED-PREVIEW-1 A1-1 — an editable template's preview PDF, made by the SAME binding and
   * renderer as "Use" from the same values the html preview shows (organization profile, the
   * sender's, then the catalog samples for what is still blank). Letterhead read-only. Writes
   * nothing: no Document, revision, asset or stored object.
   */
  private async previewPdf(
    tenant_id: string,
    resolved: ResolvedRtrTemplate,
    typeName: string,
    sampleValues: ReadonlyArray<{ readonly key: string; readonly label: string; readonly value: string }>,
    requestId: string,
  ): Promise<string> {
    const values = new Map<string, string>();
    for (const s of sampleValues) values.set(s.key, s.value.trim().length > 0 ? s.value : s.label);
    const letterhead: LetterheadModel | undefined =
      resolved.owner_scope === 'PLATFORM'
        ? await previewTenantLetterhead({ logger: this.logger, ...(this.d.tenantLogo !== undefined ? { tenantLogo: this.d.tenantLogo } : {}) }, tenant_id, requestId)
        : isHtmlContent(resolved.content) && resolved.content.logo
          ? await loadLetterhead({ templates: this.d.templates, storage: this.d.storage }, tenant_id, resolved.content.logo, requestId, typeName)
          : undefined;
    const inline_fields = isHtmlContent(resolved.content) && allowsInlineFields(resolved.content.render_schema_version)
      ? (await this.d.templates.listFieldDefinitionsOwnerAware(tenant_id, resolved.template_version_id)).map(inlineRowOf)
      : [];
    const model = await this.d.binding.bindProvided({
      content: resolved.content,
      template_version_id: resolved.template_version_id,
      tenant_id,
      values,
      requestId,
      ...(letterhead !== undefined ? { letterhead } : {}),
      ...(inline_fields.length > 0 ? { inline_fields } : {}),
    });
    const renderModel = { ...model };
    delete renderModel.bound_html;
    return Buffer.from(await this.d.render.renderPreview(renderModel)).toString('base64');
  }

  async render(input: {
    tenant_id: string;
    template_id: string;
    values: Readonly<Record<string, string>>;
    created_by: string;
    client_id: string | null;
    idempotency_key: string;
    requestId: string;
  }): Promise<SignTemplateRenderResponse> {
    const { requestId } = input;
    await this.assertTenant(input.tenant_id, requestId);
    // TEMPLATE-PRODUCT-1 §7.4 — "Use" an Aramo fixed form: the stored PDF, frozen and pinned.
    if (await this.isFixedForm(input.template_id)) return this.d.fixedForms!.render(input);
    const key = `sign-template-render:${input.idempotency_key}`;
    const request_hash = DocumentIdempotencyService.hashRequest({
      template_id: input.template_id,
      values: input.values,
      created_by: input.created_by,
      client_id: input.client_id,
    });
    // A repeated request (same key + same body) returns the SAME frozen revision — a retried
    // or replayed call never creates a second Document. Same key + different body ⇒ 409.
    const pre = await this.d.idempotency.lookup(input.tenant_id, key, request_hash);
    if (pre.kind === 'conflict') throw this.conflict(input.idempotency_key, requestId);
    if (pre.kind === 'replay') {
      const document_id = (pre.response_body as { document_id?: string } | null)?.document_id;
      if (typeof document_id === 'string') {
        const replayed = await this.frozenResponse(input.tenant_id, document_id, requestId);
        if (replayed !== null) return replayed;
      }
    }

    // 1. Resolve + pin (fail closed before any write).
    const { resolved, type } = await this.resolveTemplate(input.tenant_id, input.template_id, input.client_id, requestId);
    const variables = await this.variables(input.tenant_id, type.id, resolved, requestId);
    const sender = this.senderValues(variables, input.values, requestId);
    const values = new Map<string, string>();
    for (const v of variables) {
      if (v.source === 'ORGANIZATION' && v.value !== null) values.set(v.key, v.value);
    }
    for (const [k, v] of sender) values.set(k, v);
    const missing = variables.filter((v) => !values.has(v.key)).map((v) => v.key);
    if (missing.length > 0) {
      throw new AramoError('RTR_TEMPLATE_BINDING_MISSING', 'Fill in every template field before creating the envelope', 422, {
        requestId,
        details: { binding_key: missing[0], missing_keys: missing },
      });
    }

    // 2. Letterhead: an Aramo default takes the tenant's CURRENT profile logo (captured
    //    into a per-render tenant asset, ADR-0034 D8); a tenant html version its frozen logo.
    const letterhead: LetterheadModel | undefined =
      resolved.owner_scope === 'PLATFORM'
        ? await captureTenantLetterhead(
            {
              templates: this.d.templates,
              storage: this.d.storage,
              logger: this.logger,
              ...(this.d.tenantLogo !== undefined ? { tenantLogo: this.d.tenantLogo } : {}),
            },
            input.tenant_id,
            input.created_by,
            requestId,
          )
        : isHtmlContent(resolved.content) && resolved.content.logo
          ? await loadLetterhead({ templates: this.d.templates, storage: this.d.storage }, input.tenant_id, resolved.content.logo, requestId, type.name)
          : undefined;

    // 3. Bind (closed catalog, supplied values only) → a fully resolved RenderModel.
    // TEMPLATE-FIELDS-1 F-8 — the version's inline field rows give each marker its box size.
    const inline_fields = isHtmlContent(resolved.content) && allowsInlineFields(resolved.content.render_schema_version)
      ? (await this.d.templates.listFieldDefinitionsOwnerAware(input.tenant_id, resolved.template_version_id)).map(inlineRowOf)
      : [];
    const model = await this.d.binding.bindProvided({
      content: resolved.content,
      template_version_id: resolved.template_version_id,
      tenant_id: input.tenant_id,
      values,
      requestId,
      ...(letterhead !== undefined ? { letterhead } : {}),
      ...(inline_fields.length > 0 ? { inline_fields } : {}),
    });
    const renderModel = { ...model };
    delete renderModel.bound_html;
    const title = (model.title ?? '').trim() || resolved.template_name;

    // 4. Create the Document (idempotent on the key) and FREEZE the revision pinned to
    //    the exact template version. Nothing here is associated with ATS records.
    let doc;
    try {
      doc = await this.d.documents.createDocument(
        {
          tenant_id: input.tenant_id,
          document_type_id: type.id,
          title,
          // M-A6 §3.4 — no longer hardcoded: a template with more than one SIGNER role is
          // a MULTI_SIGNATURE document; everything else stays SINGLE_SIGNATURE.
          execution_mode: signerCount(resolved.content) > 1 ? 'MULTI_SIGNATURE' : 'SINGLE_SIGNATURE',
          source_kind: 'TEMPLATE_GENERATED',
          created_by: input.created_by,
          request_id: requestId,
        },
        { key, request_hash },
      );
    } catch (e) {
      if (e instanceof DocumentIdempotencyConflictError) throw this.conflict(input.idempotency_key, requestId);
      throw e;
    }
    const existing = await this.frozenResponse(input.tenant_id, doc.id, requestId);
    if (existing !== null) return existing;
    await this.d.render.generateRevision({
      tenant_id: input.tenant_id,
      document_id: doc.id,
      template_version_id: resolved.template_version_id,
      model: renderModel,
      actor_id: input.created_by,
      requestId,
    });
    const out = await this.frozenResponse(input.tenant_id, doc.id, requestId);
    if (out === null) throw new AramoError('DOCUMENT_RENDER_FAILED', 'the document could not be frozen', 500, { requestId });
    return out;
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  private async summary(
    tenant_id: string,
    type: { id: string; key: string; name: string },
    resolved: ResolvedRtrTemplate,
    auto: ResolvedRtrTemplate | null,
    requestId: string,
  ): Promise<SignTemplateSummary> {
    const t = await this.d.templates.findTemplateByIdOwnerAware(tenant_id, resolved.template_id);
    const v = await this.d.templates.findVersionByIdOwnerAware(tenant_id, resolved.template_version_id);
    const updated = v?.activated_at ?? t?.updated_at ?? new Date(0);
    const signing = signingOf(resolved.content);
    const is_default = auto !== null && auto.template_id === resolved.template_id;
    return {
      template_id: resolved.template_id,
      name: resolved.template_name,
      description: t?.description ?? null,
      document_type: type,
      owner_scope: resolved.owner_scope,
      resolution: is_default ? resolved.source : 'AVAILABLE',
      is_default,
      version_id: resolved.template_version_id,
      version_number: resolved.version_number,
      updated_at: updated.toISOString(),
      variables: await this.variables(tenant_id, type.id, resolved, requestId),
      category: type.name,
      signer_role_count: signing === null ? 1 : signing.roles.filter((r) => r.kind === 'SIGNER').length,
      cc_role_count: signing === null ? 0 : signing.roles.filter((r) => r.kind === 'CC').length,
      // A template renders exactly one document.
      document_count: 1,
      routing_mode: signing?.routing_mode ?? 'PARALLEL',
      signing,
    };
  }

  // M-A6 §3.1 — every ACTIVE template of the type the tenant may use, each pinned to its
  // current ACTIVE version and parsed like the automatic resolution. The auto-resolved one
  // keeps its resolution source; the rest are AVAILABLE. A template whose current version
  // is unusable is left out (logged) — it can be neither previewed nor rendered.
  private async usableTemplates(
    tenant_id: string,
    type: { id: string },
    client_id: string | null,
    auto: ResolvedRtrTemplate | null,
    requestId: string,
  ): Promise<ResolvedRtrTemplate[]> {
    // TEMPLATE-PRODUCT-1 §6.3 — Sign offers only templates tagged `sign`.
    const rows = await this.d.templates.listUsableTemplatesForTenant(tenant_id, type.id, client_id, new Date(), 'sign');
    const out: ResolvedRtrTemplate[] = [];
    for (const t of rows) {
      if (auto !== null && auto.template_id === t.id) {
        out.push(auto);
        continue;
      }
      if (t.current_version_id === null) continue;
      const version = await this.d.templates.findVersionByIdOwnerAware(tenant_id, t.current_version_id);
      if (version === null || version.template_id !== t.id || version.status !== 'ACTIVE') {
        this.logger.warn(`sign template ${t.id} skipped: current version not usable`);
        continue;
      }
      try {
        out.push(
          this.d.resolver.pinned({
            template: t,
            version,
            owner_scope: t.owner_scope === 'PLATFORM' ? 'PLATFORM' : 'TENANT',
            source: t.owner_scope === 'PLATFORM' ? 'PLATFORM_DEFAULT' : 'TENANT_SELECTION',
            requestId,
          }),
        );
      } catch (e) {
        if (!(e instanceof AramoError)) throw e;
        this.logger.warn(`sign template ${t.id} skipped: ${e.code}`);
      }
    }
    // Defensive: the automatic choice is always offered (it is drawn from the same rows,
    // so this only matters if the two ever diverge).
    if (auto !== null && !out.some((r) => r.template_id === auto.template_id)) out.unshift(auto);
    return out;
  }

  // TEMPLATE-PRODUCT-1 §5.4 — the configured EDITABLE types tagged `sign` (each confirmed by
  // the capability port, so no type renders without its content capability).
  // §7.4 (TP-6): fixed forms tagged `sign` take their own (PDF) path — SignFixedFormsService
  // lists them, and preview / render delegate to it (isFixedForm) before this editable path.
  private async renderableTypes(): Promise<Array<{ id: string; key: string; name: string }>> {
    const caps = this.d.caps;
    if (caps === undefined) return [];
    const out: Array<{ id: string; key: string; name: string }> = [];
    for (const t of await this.d.templates.listConfiguredTemplateTypes('EDITABLE', 'sign')) {
      if (await caps.isConfigurable(t.id)) out.push({ id: t.id, key: t.key, name: t.name });
    }
    return out;
  }

  // TEMPLATE-PRODUCT-1 §7.4 — an Aramo fixed form (only with the fixed-form path wired).
  private async isFixedForm(template_id: string): Promise<boolean> {
    return this.d.fixedForms !== undefined && UUID_RE.test(template_id) && (await this.d.fixedForms.handles(template_id));
  }

  // Unknown tenant ⇒ 404: a Document is never written for a tenant that does not exist.
  private async assertTenant(tenant_id: string, requestId: string): Promise<void> {
    if (!UUID_RE.test(tenant_id) || (await this.d.tenants.findById(tenant_id)) === null) {
      throw new AramoError('NOT_FOUND', 'tenant not found', 404, { requestId, details: { reason: 'tenant_unknown' } });
    }
  }

  // The template must be one the list offers NOW (M-A6 §3.1: every ACTIVE template the
  // tenant may use). Anything else — another tenant's template, a draft or retired one, an
  // Aramo default the tenant never adopted, a withdrawn default — reads as not found;
  // nothing is rendered from it.
  private async resolveTemplate(
    tenant_id: string,
    template_id: string,
    client_id: string | null,
    requestId: string,
  ): Promise<{ resolved: ResolvedRtrTemplate; type: { id: string; key: string; name: string } }> {
    const notFound = (reason: string): AramoError =>
      new AramoError('TEMPLATE_NOT_FOUND', `template ${template_id} is not available to this organization`, 404, {
        requestId,
        details: { reason },
      });
    if (!UUID_RE.test(template_id)) throw notFound('invalid_id');
    const t = await this.d.templates.findTemplateByIdOwnerAware(tenant_id, template_id);
    if (t === null) throw notFound('unknown_template');
    const type = (await this.renderableTypes()).find((x) => x.id === t.document_type_id);
    if (type === undefined) throw notFound('document_type_not_renderable');
    // M-A6 §3.1 — the user chooses among the templates the list offers (same rules).
    let auto: ResolvedRtrTemplate | null = null;
    try {
      auto = await this.d.resolver.resolveActive({ tenant_id, client_id, requestId, document_type_id: type.id, product: 'sign' });
    } catch (e) {
      if (!(e instanceof AramoError)) throw e;
    }
    const resolved = (await this.usableTemplates(tenant_id, type, client_id, auto, requestId)).find((r) => r.template_id === template_id);
    if (resolved === undefined) throw notFound('not_a_usable_template');
    return { resolved, type };
  }

  private async variables(
    tenant_id: string,
    document_type_id: string,
    resolved: ResolvedRtrTemplate,
    requestId: string,
  ): Promise<SignTemplateVariable[]> {
    const used = this.d.binding.usedKeys(resolved.content, requestId);
    const org = await this.d.binding.organizationValues(tenant_id, requestId);
    const catalog = this.d.caps !== undefined ? await this.d.caps.listAllowedBindings(document_type_id) : [];
    const order = new Map(catalog.map((c, i) => [c.key, i]));
    const byKey = new Map(catalog.map((c) => [c.key, c]));
    return [...used]
      .sort((a, b) => (order.get(a) ?? 1e6) - (order.get(b) ?? 1e6) || (a < b ? -1 : 1))
      .map((key) => {
        const c = byKey.get(key);
        const value = ORGANIZATION_KEYS.has(key) ? (org.get(key) ?? null) : null;
        return {
          key,
          label: c?.label ?? key,
          group: c?.group ?? '',
          source: value !== null ? 'ORGANIZATION' : 'SENDER',
          value,
        };
      });
  }

  // Sender values: only SENDER variables of this template, plain strings, bounded.
  private senderValues(
    variables: readonly SignTemplateVariable[],
    raw: Readonly<Record<string, string>>,
    requestId: string,
  ): Map<string, string> {
    const sender = new Set(variables.filter((v) => v.source === 'SENDER').map((v) => v.key));
    const known = new Set(variables.map((v) => v.key));
    const entries = Object.entries(raw ?? {});
    if (entries.length > MAX_VALUES) throw invalid('too many values', requestId, { reason: 'too_many_values' });
    const out = new Map<string, string>();
    for (const [key, value] of entries) {
      if (typeof value !== 'string') throw invalid(`value for ${key} must be text`, requestId, { reason: 'value_not_text', key });
      if (!known.has(key)) throw invalid(`${key} is not a field of this template`, requestId, { reason: 'unknown_variable', key });
      if (!sender.has(key)) {
        throw invalid(`${key} comes from your organization profile`, requestId, { reason: 'variable_not_sender_fillable', key });
      }
      const v = value.trim();
      if (v.length > MAX_VALUE_LENGTH) throw invalid(`value for ${key} is too long`, requestId, { reason: 'value_too_long', key });
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) throw invalid(`value for ${key} has control characters`, requestId, { reason: 'value_invalid', key });
      if (v.length > 0) out.set(key, v);
    }
    return out;
  }

  // The frozen revision of a Document created through this path, or null when it has none
  // yet (a create that crashed before rendering — the caller renders it now).
  private async frozenResponse(tenant_id: string, document_id: string, requestId: string): Promise<SignTemplateRenderResponse | null> {
    const doc = await this.d.documents.getDocument(tenant_id, document_id).catch(() => null);
    if (doc === null) return null;
    const rev = await this.d.documents.getCurrentRevision(tenant_id, document_id);
    if (rev === null || rev.content_sha256 === null || rev.template_version_id === null) return null;
    const version = await this.d.templates.findVersionByIdOwnerAware(tenant_id, rev.template_version_id);
    if (version === null) throw new AramoError('TEMPLATE_VERSION_NOT_FOUND', 'pinned template version not found', 404, { requestId });
    const defs = await this.d.templates.listFieldDefinitionsOwnerAware(tenant_id, version.id);
    const signing = signingOf(version.field_schema);
    // TEMPLATE-FIELDS-1 F-10 (ruling R-3) — the rows of fields placed in the text (rtr-html-v3)
    // take their positions from THIS render's manifest (never stored on the frozen version). A
    // row the renderer did not place fails, never a silent drop (field_not_placed).
    const inlineVersion = isHtmlContentVersion(version.render_schema_version) && allowsInlineFields(version.render_schema_version);
    const placed = inlineVersion ? inlinePlacements(rev.render_manifest) : new Map<string, SignTemplateInlineField>();
    if (inlineVersion) {
      const unplaced = defs.filter((f) => !placed.has(f.field_key)).map((f) => f.field_key);
      if (unplaced.length > 0) {
        throw new AramoError('DOCUMENT_RENDER_FAILED', 'A field in the template text was not placed', 422, {
          requestId,
          details: { reason: 'field_not_placed', keys: unplaced },
        });
      }
    }
    const geometry = (f: { field_key: string; page_number: number | null; x: number | null; y: number | null; width: number | null; height: number | null }) => {
      const p = placed.get(f.field_key);
      return p !== undefined
        ? { page_number: p.page_number, x: p.x, y: p.y, width: p.width, height: p.height }
        : { page_number: f.page_number, x: f.x, y: f.y, width: f.width, height: f.height };
    };
    return {
      document_id,
      document_revision_ref: rev.id,
      source_sha256: rev.content_sha256,
      byte_size: rev.byte_size ?? 0,
      title: doc.title,
      template_id: version.template_id,
      template_version_id: version.id,
      version_number: version.version_number,
      signature_fields: signatureFields(rev.render_manifest, signing !== null),
      field_definitions: defs.map(
        (f): SignTemplateFieldDefinition => ({
          field_key: f.field_key,
          field_type: f.field_type,
          signer_role: f.signer_role,
          required: f.required,
          ...geometry(f),
          // FIELD-PARITY-1 P1-4 — the settings travel with the field (no silent drop).
          label: f.label ?? null,
          group_key: f.group_key ?? null,
          group_rule: f.group_rule ?? null,
          min_selected: f.min_selected ?? null,
          name_mode: f.name_mode ?? null,
          // FIELD-PARITY-1 P3 §6.2 — every other setting travels too.
          tooltip: f.tooltip ?? null,
          placeholder: f.placeholder ?? null,
          read_only: f.read_only === true,
          sender_filled: f.sender_filled === true,
          validation: f.validation ?? null,
          font_size: f.font_size ?? null,
          data_name: f.data_name ?? null,
          options: (f.options ?? null) as Readonly<Record<string, unknown>> | null,
          // FIELD-PARITY-2 B-2 — the condition travels too (the carry translates its trigger, B-9).
          condition: (f.condition ?? null) as SignTemplateFieldDefinition['condition'],
        }),
      ),
      signing,
      ...(placed.size > 0 ? { inline_fields: [...placed.values()] } : {}),
    };
  }

  private conflict(idempotency_key: string, requestId: string): AramoError {
    return new AramoError('IDEMPOTENCY_KEY_CONFLICT', 'this idempotency key was used for a different request', 409, {
      requestId,
      details: { idempotency_key },
    });
  }
}

// The renderer-drawn signature block (frozen in render_manifest.signature_fields).
// Without roles: SIGNATURE + SIGN_DATE of the single block (the talent's printed name is
// drawn text), exactly as before. M-A6 §3.3 — with roles: every placement of every role
// block, SIGNER_NAME included, each carrying its role_key.
export function signatureFields(manifest: unknown, withRoles = false): SignTemplateSignatureField[] {
  const raw = (manifest as { signature_fields?: unknown } | null)?.signature_fields;
  if (!Array.isArray(raw)) return [];
  const out: SignTemplateSignatureField[] = [];
  for (const f of raw as Array<Record<string, unknown>>) {
    const type = f['field_type'];
    if (type !== 'SIGNATURE' && type !== 'SIGN_DATE' && !(withRoles && type === 'SIGNER_NAME')) continue;
    const [page, x, y, width, height] = [f['page_number'], f['x'], f['y'], f['width'], f['height']];
    if (typeof page !== 'number' || typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number') continue;
    const role_key = f['role_key'];
    if (withRoles) {
      if (typeof role_key !== 'string') continue;
      out.push({ field_type: type, page_number: page, x, y, width, height, role_key });
    } else {
      out.push({ field_type: type, page_number: page, x, y, width, height });
    }
  }
  return out;
}

// TEMPLATE-FIELDS-1 F-10 — the inline field positions a render recorded (render_manifest.inline_fields),
// by key, in drawing order.
export function inlinePlacements(manifest: unknown): Map<string, SignTemplateInlineField> {
  const raw = (manifest as { inline_fields?: unknown } | null)?.inline_fields;
  const out = new Map<string, SignTemplateInlineField>();
  if (!Array.isArray(raw)) return out;
  for (const f of raw as Array<Record<string, unknown>>) {
    const [key, page, x, y, width, height] = [f['field_key'], f['page_number'], f['x'], f['y'], f['width'], f['height']];
    if (typeof key !== 'string' || typeof page !== 'number' || typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number') continue;
    if (!out.has(key)) out.set(key, { field_key: key, page_number: page, x, y, width, height });
  }
  return out;
}

// M-A6 §3.2 — the signing roles of a content version (null without `signing`), from either
// the parsed content or a raw stored field_schema (re-validated; invalid ⇒ null).
function signingOf(content: RtrTemplateContent | unknown): SignTemplateSigning | null {
  const raw = (content as { render_schema_version?: unknown; signing?: unknown } | null) ?? null;
  if (raw === null || !isHtmlContentVersion(raw.render_schema_version) || raw.signing === undefined) return null;
  const parsed = parseSigningConfig(raw.signing);
  return 'issue' in parsed ? null : parsed.signing;
}

function signerCount(content: RtrTemplateContent): number {
  return isHtmlContent(content) ? signerRoles(content).length : 1;
}

import { Injectable, Logger } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { TemplatesRepository, type TemplateCapabilitiesPort } from '@aramo/documents';
import {
  type ApprovedTemplateDetailsV1,
  type ApprovedTemplateFieldV1,
  type ApprovedTemplateProduct,
  type SignTemplateListResponse,
  type SignTemplateSummary,
  type SignTemplateVariable,
} from '@aramo/documents-contracts';
import { type OrgTenantStatusReader, type RtrTemplateResolverService } from '@aramo/documents-runtime';
import {
  editableTemplateKeys,
  signingOf,
  variableClassOf,
  type ResolvedRtrTemplate,
  type TemplateProvidedBindingService,
} from '@aramo/template-fill';

import { type SignFixedFormsService } from './sign-fixed-forms.service.js';

// DOC-TEMPLATE-LIB-1 T-5 — Implementation Directive v1.0 (LOCKED) §7 (ADR-0034 D6, D7, D8,
// D12; Conforming Amendment #9). The Documents side of "start an Aramo Sign envelope from a
// template". Called ONLY by sign-service over the signed service-to-service channel
// (DocumentsEsignTemplatesController, ApprovedTemplateController); sign-service never touches the
// documents schema.
//
// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-3 / A2-6 — Aramo
// Sign fills, renders and stores its template documents ITSELF (sign-service, @aramo/template-fill).
// The fill routes (preview, render) and the fixed-form render path behind them are removed; nothing
// here writes a Document, a revision or an object. What remains: the template list (A2-5: variable
// keys only — Sign fills the organization values from the organization-branding contract) and the
// approved-template contract's extension for Sign's chosen template (choose / editableDetails).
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
//   choose  — A2-1: the approved-template contract's `template_id`: one of the templates the list
//             offers now, pinned to its current version (an Aramo fixed form: SignFixedFormsService).
//
// TEMPLATE-PRODUCT-1 §5.4 — renderable = every configured EDITABLE document type tagged
// `sign` (the one content contract rtr-html-v1, §5.2; rtr-generated-v1 read-compatible for
// old RTR rows), decided from data (TemplateCapabilitiesPort.isConfigurable, §5.1). Each type
// is resolved per document type through the shared resolver / binding / letterhead modules
// (generalised, not duplicated, §5.6). Values the organization profile does not supply are
// sender-filled (unchanged). Fixed forms tagged `sign` join in TP-6 (§7.4) — see
// renderableTypes().

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A2-1 — a stored TemplateFieldDefinition row as the approved-template contract carries it. */
export function approvedFieldOf(f: {
  field_key: string;
  field_type: string;
  binding_key: string | null;
  signer_role: string | null;
  required: boolean;
  ordinal: number;
  page_number: number | null;
  x: number | null;
  y: number | null;
  width: number | null;
  height: number | null;
  label?: string | null;
  group_key?: string | null;
  group_rule?: string | null;
  min_selected?: number | null;
  name_mode?: string | null;
  tooltip?: string | null;
  placeholder?: string | null;
  read_only?: boolean | null;
  sender_filled?: boolean | null;
  validation?: string | null;
  font_size?: number | null;
  data_name?: string | null;
  options?: unknown;
  condition?: unknown;
}): ApprovedTemplateFieldV1 {
  return {
    field_key: f.field_key,
    field_type: f.field_type,
    binding_key: f.binding_key,
    signer_role: f.signer_role,
    required: f.required,
    ordinal: f.ordinal,
    page_number: f.page_number,
    x: f.x,
    y: f.y,
    width: f.width,
    height: f.height,
    label: f.label ?? null,
    group_key: f.group_key ?? null,
    group_rule: f.group_rule ?? null,
    min_selected: f.min_selected ?? null,
    name_mode: f.name_mode ?? null,
    tooltip: f.tooltip ?? null,
    placeholder: f.placeholder ?? null,
    read_only: f.read_only === true,
    sender_filled: f.sender_filled === true,
    validation: f.validation ?? null,
    font_size: f.font_size ?? null,
    data_name: f.data_name ?? null,
    options: (f.options ?? null) as Record<string, unknown> | null,
    condition: (f.condition ?? null) as Record<string, unknown> | null,
  };
}

export interface SignTemplateLibraryDeps {
  templates: TemplatesRepository;
  resolver: RtrTemplateResolverService;
  // The closed-catalog used-key rule only (usedKeys); A2-3 — Sign binds with the same code.
  binding: Pick<TemplateProvidedBindingService, 'usedKeys'>;
  // The tenant existence check only (assertTenant). Documents Amendment A3 (LOCKED) A3-9 / D-8 —
  // org-service's tenant-status contract (ORG_TENANT_STATUS_READER), never the identity Tenant table.
  tenants: Pick<OrgTenantStatusReader, 'read'>;
  caps?: TemplateCapabilitiesPort;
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

  /**
   * Aramo-Documents-Service-Amendment-A2 A2-1 — the approved-template contract's `template_id`: the
   * chosen template must be one the list offers NOW (same rules as before A2: product-tagged, every
   * ACTIVE template the tenant may use, pinned to its current ACTIVE version); anything else reads as
   * not found. An Aramo fixed form answers with its official PDF (SignFixedFormsService).
   */
  async choose(input: {
    tenant_id: string;
    template_id: string;
    document_type_id: string | null;
    client_id: string | null;
    product: ApprovedTemplateProduct;
    requestId: string;
  }): Promise<
    | { kind: 'EDITABLE'; resolved: ResolvedRtrTemplate; document_type: { id: string; key: string; name: string } }
    | { kind: 'FIXED_FORM'; response: Awaited<ReturnType<SignFixedFormsService['approved']>> }
  > {
    await this.assertTenant(input.tenant_id, input.requestId);
    if (input.product === 'sign' && (await this.isFixedForm(input.template_id))) {
      const response = await this.d.fixedForms!.approved(input);
      if (input.document_type_id !== null && response.details?.document_type.id !== input.document_type_id) throw notUsable(input.template_id, input.requestId);
      return { kind: 'FIXED_FORM', response };
    }
    const { resolved, type } = await this.resolveTemplate(input.tenant_id, input.template_id, input.client_id, input.requestId, input.product);
    if (input.document_type_id !== null && type.id !== input.document_type_id) throw notUsable(input.template_id, input.requestId);
    return { kind: 'EDITABLE', resolved, document_type: type };
  }

  /** A2-1 — an editable version's details: its type's catalog (classified) and its field definitions. */
  async editableDetails(input: { tenant_id: string; resolved: ResolvedRtrTemplate; document_type_id: string; requestId: string }): Promise<ApprovedTemplateDetailsV1> {
    const named = (await this.d.templates.listConfiguredTemplateTypes('EDITABLE')).find((t) => t.id === input.document_type_id);
    const cat = (await this.d.caps?.bindingCatalog?.(input.document_type_id)) ?? null;
    const fields = await this.d.templates.listFieldDefinitionsOwnerAware(input.tenant_id, input.resolved.template_version_id);
    return {
      template_kind: 'EDITABLE',
      document_type: { id: input.document_type_id, key: named?.key ?? '', name: named?.name ?? '' },
      variable_catalog: (cat?.allowed ?? []).map((c) => ({ key: c.key, label: c.label, group: c.group, sample: c.sample, classification: variableClassOf(c.key) })),
      unresolvable_keys: [...(cat?.unresolvable ?? [])],
      field_definitions: fields.map((f) => approvedFieldOf(f)),
      fixed_form: null,
    };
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
      variables: await this.variables(type.id, resolved, requestId),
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
    product: ApprovedTemplateProduct = 'sign',
  ): Promise<ResolvedRtrTemplate[]> {
    // TEMPLATE-PRODUCT-1 §6.3 — Sign offers only templates tagged `sign` (A2-1: the caller's product).
    const rows = await this.d.templates.listUsableTemplatesForTenant(tenant_id, type.id, client_id, new Date(), product);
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
  private async renderableTypes(product: ApprovedTemplateProduct = 'sign'): Promise<Array<{ id: string; key: string; name: string }>> {
    const caps = this.d.caps;
    if (caps === undefined) return [];
    const out: Array<{ id: string; key: string; name: string }> = [];
    for (const t of await this.d.templates.listConfiguredTemplateTypes('EDITABLE', product)) {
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
    if (!UUID_RE.test(tenant_id) || (await this.d.tenants.read(tenant_id, requestId)) === null) {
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
    product: ApprovedTemplateProduct = 'sign',
  ): Promise<{ resolved: ResolvedRtrTemplate; type: { id: string; key: string; name: string } }> {
    const notFound = (reason: string): AramoError =>
      new AramoError('TEMPLATE_NOT_FOUND', `template ${template_id} is not available to this organization`, 404, {
        requestId,
        details: { reason },
      });
    if (!UUID_RE.test(template_id)) throw notFound('invalid_id');
    const t = await this.d.templates.findTemplateByIdOwnerAware(tenant_id, template_id);
    if (t === null) throw notFound('unknown_template');
    const type = (await this.renderableTypes(product)).find((x) => x.id === t.document_type_id);
    if (type === undefined) throw notFound('document_type_not_renderable');
    // M-A6 §3.1 — the user chooses among the templates the list offers (same rules).
    let auto: ResolvedRtrTemplate | null = null;
    try {
      auto = await this.d.resolver.resolveActive({ tenant_id, client_id, requestId, document_type_id: type.id, product });
    } catch (e) {
      if (!(e instanceof AramoError)) throw e;
    }
    const resolved = (await this.usableTemplates(tenant_id, type, client_id, auto, requestId, product)).find((r) => r.template_id === template_id);
    if (resolved === undefined) throw notFound('not_a_usable_template');
    return { resolved, type };
  }

  // A2-5 — the variable KEYS a template uses (catalog order), with label, group and the catalog
  // classification as `source` (ORGANIZATION / SENDER); never an organization value: Aramo Sign fills
  // the ORGANIZATION ones from the organization-branding contract (@aramo/template-fill
  // fillListedVariables), so `value` is always null here.
  private async variables(document_type_id: string, resolved: ResolvedRtrTemplate, requestId: string): Promise<SignTemplateVariable[]> {
    const catalog = this.d.caps !== undefined ? await this.d.caps.listAllowedBindings(document_type_id) : [];
    const keys = editableTemplateKeys(resolved.content, catalog, this.d.binding, requestId);
    const byKey = new Map(catalog.map((c) => [c.key, c]));
    return keys.map((key) => ({ key, label: byKey.get(key)?.label ?? key, group: byKey.get(key)?.group ?? '', source: variableClassOf(key), value: null }));
  }
}

function notUsable(template_id: string, requestId: string): AramoError {
  return new AramoError('TEMPLATE_NOT_FOUND', `template ${template_id} is not available to this organization`, 404, {
    requestId,
    details: { reason: 'not_a_usable_template' },
  });
}

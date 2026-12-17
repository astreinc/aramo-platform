import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import { AuthContext, JwtAuthGuard, type AuthContextType } from '@aramo/auth';
import { RequireScopes, RolesGuard } from '@aramo/authorization';
import { EntitlementGuard, RequireCapability, COMMERCE_PLAN_ACCESS, type CommercePlanAccess } from '@aramo/commerce-contracts';

import { TemplatesRepository } from './templates.repository.js';
import {
  TEMPLATE_CAPABILITIES,
  TEMPLATE_TENANT_BRANDING,
  type TemplateCapabilitiesPort,
  type TemplateTenantBrandingPort,
} from './template-capabilities.port.js';
import { TemplateNotFoundError, TemplateSelectionInvalidError } from './domain/errors.js';
import { TEMPLATE_AUDIT, type TemplateAuditPort } from './template-audit.port.js';
import { templateErrorToHttp } from './templates.controller.js';
import { TEMPLATE_PRODUCT_KEYS, entitledTemplateProducts, visibleToTenant } from './template-products.js';
import { type TemplateMasterView } from './template-master.js';

// DOC-TEMPLATE-LIB-1 T-4 — Implementation Directive v1.0 (LOCKED) §8.2 (ADR-0034 D3, D4,
// D5, D6, D8, D11): the tenant template-library reads + the explicit selection, for the
// Org Home "Document templates" section. Same `v1/document-templates` family and the same
// guards as DocumentTemplatesController (JwtAuthGuard + EntitlementGuard + RolesGuard,
// capability `core`, document_template:read / :manage).
//
//   GET    library                — the gallery: the tenant's own templates ∪ the Aramo
//                                   (PLATFORM) defaults the tenant can resolve now (ACTIVE,
//                                   current version, withdrawal not yet effective). Only
//                                   the CURRENT version of a default is shown (D3).
//   GET    library/:id/preview    — an Aramo default's current version rendered with the
//                                   tenant's branding (organization.* values from the
//                                   tenant profile) and fixed samples for every other
//                                   variable. Read-only: records no preview, writes nothing.
//   GET    selections             — the tenant's active choices.
//   PUT    selections             — set the active choice for (type, optional client) to an
//                                   Aramo default or one of the tenant's own templates.
//   DELETE selections             — clear it: the type reverts to the Aramo default.
//
// "Create your own document template" (D5) is the existing POST /v1/document-templates
// (a TENANT template, written from scratch). Copying a default is POST
// /v1/document-templates/adopt (ORG-UX-1 §5.1), which records adopted_from_* provenance.
// TEMPLATE-SYNC-1 §0 (amends ORG-UX-1 §5.1 / ADR-0034 D3): that lineage may be read to tell a
// company that a newer master version exists or that the master was withdrawn (the `master`
// object on TENANT items), and to start an update the company asks for; resolution and
// rendering never read it. Every write here is TENANT-scoped (TenantTemplateSelection rows of
// the caller's tenant); no tenant route can write a PLATFORM row.
//
// Registered BEFORE DocumentTemplatesController in DocumentsModule so the static paths
// (`library`, `selections`) win over its `:id` route.
//
// TEMPLATE-PRODUCT-1 (Directive v1.0 LOCKED §6.3, superseding ADR-0034 D9 "every tenant sees
// every default") — product tags are ENFORCED. Let E = the tenant's entitlement capabilities
// (the entitlement store the EntitlementGuard and TenantEntitlementReader read). The gallery,
// the default preview and Adopt offer only Aramo defaults whose products ∩ E ≠ ∅. The
// tenant's own templates carry their server-written tags (`products`, §6.1). The response
// names the template products the tenant is entitled to (`entitled_products`, the gallery's
// product chips).

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validate(condition: boolean, message: string, requestId: string): void {
  if (!condition) throw new AramoError('VALIDATION_ERROR', message, 400, { requestId });
}

function toHttp(e: unknown, requestId: string): AramoError {
  if (e instanceof TemplateSelectionInvalidError) {
    return new AramoError('VALIDATION_ERROR', e.message, 422, { requestId, details: { reason: e.reason } });
  }
  return templateErrorToHttp(e, requestId);
}

interface SetSelectionBody {
  document_type_id: string;
  client_id?: string | null;
  template_id: string;
}

export interface TemplateLibraryItem {
  readonly id: string;
  readonly owner_scope: 'PLATFORM' | 'TENANT';
  readonly document_type_id: string;
  readonly name: string;
  readonly description: string | null;
  readonly template_kind: string;
  readonly status: string;
  readonly client_id: string | null;
  readonly current_version_id: string | null;
  readonly current_version_number: number | null;
  // "Updated {date}": the current version's activation, else the template's last change.
  readonly updated_at: string;
  readonly products: readonly string[] | null;
  readonly withdraw_effective_at: string | null;
  readonly configurable: boolean;
  // TEMPLATE-SYNC-1 S-3 — the server-computed master of an ADOPTED tenant template (null for
  // an Aramo default and for a template the tenant wrote itself).
  readonly master: TemplateMasterView | null;
  // TEMPLATES-UX-1 R-4 (D-4) — the open draft of a TENANT template (null when none, and for an
  // Aramo default). Additive.
  readonly draft: TemplateLibraryDraft | null;
  // TEMPLATES-UX-1 D-5 — the labels of the current version's signing roles (SIGNER, in order);
  // null when the version names none. Additive.
  readonly signer_roles: readonly string[] | null;
}

export interface TemplateLibraryDraft {
  readonly version_number: number;
  readonly created_by: string;
  readonly created_at: string;
}

/** D-5 — SIGNER role labels from a version's field_schema.signing (null when none). */
export function signerRoleLabels(field_schema: unknown): string[] | null {
  const signing = (field_schema as { signing?: unknown } | null)?.signing;
  const roles = (signing as { roles?: unknown } | null | undefined)?.roles;
  if (!Array.isArray(roles)) return null;
  const labels = roles
    .filter((r): r is { label: string; kind?: unknown; order?: unknown } => r !== null && typeof r === 'object' && typeof (r as { label?: unknown }).label === 'string')
    .filter((r) => r.kind === undefined || r.kind === 'SIGNER')
    .sort((a, b) => (typeof a.order === 'number' ? a.order : 0) - (typeof b.order === 'number' ? b.order : 0))
    .map((r) => r.label.trim())
    .filter((l) => l !== '');
  return labels.length > 0 ? labels : null;
}

export interface TemplateLibraryDocumentType {
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly configurable: boolean;
  // TEMPLATE-PRODUCT-1 §4.1 — the type's products and gallery category (additive).
  readonly products: readonly string[];
  readonly category: string | null;
}

@Controller('v1/document-templates')
@UseGuards(JwtAuthGuard, EntitlementGuard, RolesGuard)
@RequireCapability('core')
export class DocumentTemplateLibraryController {
  constructor(
    private readonly repo: TemplatesRepository,
    @Optional() @Inject(TEMPLATE_CAPABILITIES) private readonly caps?: TemplateCapabilitiesPort,
    @Optional() @Inject(TEMPLATE_TENANT_BRANDING) private readonly branding?: TemplateTenantBrandingPort,
    // ORG-UX-1 §5.4 — selection set / cleared are audited (non-swallowing seam).
    @Optional() @Inject(TEMPLATE_AUDIT) private readonly audit?: TemplateAuditPort,
    // TEMPLATE-PRODUCT-1 §6.3 — E (CommercePlanAccessModule, imported by DocumentsModule: always
    // injected). Absent only when the controller is constructed directly (unit specs).
    @Inject(COMMERCE_PLAN_ACCESS) private readonly entitlements?: CommercePlanAccess,
  ) {}

  // §6.3 — the template products the tenant is entitled to (E ∩ {ats, sign}).
  private async entitled(tenant_id: string): Promise<string[]> {
    if (this.entitlements === undefined) return [...TEMPLATE_PRODUCT_KEYS];
    return entitledTemplateProducts(await this.entitlements.getCapabilities(tenant_id));
  }

  @Get('library')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_template:read')
  async library(@AuthContext() auth: AuthContextType) {
    const now = new Date();
    const entitled = await this.entitled(auth.tenant_id);
    const systemTypes = await this.repo.listSystemDocumentTypes();
    // TEMPLATE-PRODUCT-1 §7.3 — an Aramo fixed form is never adopted, so it is not a gallery
    // item: it is listed read-only under Our templates (GET library/fixed-forms, apps/documents-service).
    const fixedFormTypes = new Set(systemTypes.filter((d) => d.template_kind === 'FIXED_FORM').map((d) => d.id));
    const rows = (await this.repo.listTemplatesForTenantIncludingPlatform(auth.tenant_id)).filter((t) =>
      t.owner_scope === 'PLATFORM'
        ? t.tenant_id === null &&
          t.status === 'ACTIVE' &&
          t.current_version_id !== null &&
          (t.withdraw_effective_at === null || t.withdraw_effective_at > now) &&
          visibleToTenant(t.products, entitled) &&
          !fixedFormTypes.has(t.document_type_id)
        : t.tenant_id === auth.tenant_id,
    );
    const versions = await this.repo.listVersionSummariesOwnerAware(
      auth.tenant_id,
      rows.map((t) => t.current_version_id).filter((id): id is string => id !== null),
    );
    const byId = new Map(versions.map((v) => [v.id, v]));
    // TEMPLATE-PRODUCT-1 §5.1 — configurability is data (one read per distinct type).
    const configurable = await this.configurableTypes([...rows.map((t) => t.document_type_id), ...systemTypes.map((d) => d.id)]);
    const masters = await this.repo.masterViewsForTenant(auth.tenant_id, { now });
    const drafts = new Map<string, TemplateLibraryDraft>();
    for (const d of await this.repo.listDraftSummaries(
      auth.tenant_id,
      rows.filter((t) => t.owner_scope !== 'PLATFORM').map((t) => t.id),
    )) {
      if (!drafts.has(d.template_id)) {
        drafts.set(d.template_id, { version_number: d.version_number, created_by: d.created_by, created_at: d.created_at.toISOString() });
      }
    }
    const items: TemplateLibraryItem[] = rows.map((t) => {
      const v = t.current_version_id !== null ? byId.get(t.current_version_id) : undefined;
      const platform = t.owner_scope === 'PLATFORM';
      return {
        id: t.id,
        owner_scope: platform ? 'PLATFORM' : 'TENANT',
        document_type_id: t.document_type_id,
        name: t.name,
        description: t.description,
        template_kind: t.template_kind,
        status: t.status,
        client_id: t.client_id,
        current_version_id: t.current_version_id,
        current_version_number: v?.version_number ?? null,
        updated_at: (v?.activated_at ?? t.updated_at).toISOString(),
        // TEMPLATE-PRODUCT-1 §6.1 — a tenant template's own (server-written) tags.
        products: t.products ?? (platform ? [] : null),
        withdraw_effective_at: platform && t.withdraw_effective_at !== null ? t.withdraw_effective_at.toISOString() : null,
        configurable: configurable.has(t.document_type_id),
        master: platform ? null : (masters.get(t.id) ?? null),
        draft: platform ? null : (drafts.get(t.id) ?? null),
        signer_roles: v !== undefined ? signerRoleLabels(v.field_schema) : null,
      };
    });
    const document_types: TemplateLibraryDocumentType[] = systemTypes.map((d) => ({
      id: d.id,
      key: d.key,
      name: d.name,
      configurable: configurable.has(d.id),
      products: [...d.products],
      category: d.category,
    }));
    return { items, document_types, entitled_products: entitled };
  }

  // The configurable document types among `ids` (the capability port decides; none without it).
  private async configurableTypes(ids: readonly string[]): Promise<ReadonlySet<string>> {
    const out = new Set<string>();
    const caps = this.caps;
    if (caps === undefined) return out;
    for (const id of new Set(ids)) if (await caps.isConfigurable(id)) out.add(id);
    return out;
  }

  @Get('library/:id/preview')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_template:read')
  async previewDefault(@AuthContext() auth: AuthContextType, @Param('id') id: string, @RequestId() requestId: string) {
    try {
      validate(UUID_RE.test(id), 'id must be a uuid', requestId);
      const t = await this.repo.findTemplateByIdOwnerAware(auth.tenant_id, id);
      const now = new Date();
      if (
        t === null ||
        t.owner_scope !== 'PLATFORM' ||
        t.status !== 'ACTIVE' ||
        t.current_version_id === null ||
        (t.withdraw_effective_at !== null && t.withdraw_effective_at <= now) ||
        // TEMPLATE-PRODUCT-1 §6.3 — a default for products the tenant has none of is not offered.
        !visibleToTenant(t.products, await this.entitled(auth.tenant_id))
      ) {
        throw new TemplateNotFoundError(id);
      }
      const caps = this.caps;
      validate(caps !== undefined && (await caps.isConfigurable(t.document_type_id)), 'this document type is not configurable', requestId);
      const v = await this.repo.getPlatformVersion(t.current_version_id);
      const brand = this.branding !== undefined
        ? await this.branding.forTenant(auth.tenant_id)
        : { organization_name: null, logo_available: false, values: {} };
      const preview = await caps!.renderSamplePreview({
        document_type_id: t.document_type_id,
        field_schema: v.field_schema,
        render_schema_version: v.render_schema_version,
        requestId,
        sample_overrides: brand.values,
      });
      return {
        ...preview,
        template_id: t.id,
        version_id: v.id,
        version_number: v.version_number,
        updated_at: (v.activated_at ?? t.updated_at).toISOString(),
        // The tenant letterhead the generated document carries (D8): the organisation name
        // and whether the tenant profile has a logo (captured when the document is generated).
        letterhead: { organization_name: brand.organization_name, logo_available: brand.logo_available },
      };
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Get('selections')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_template:read')
  async listSelections(@AuthContext() auth: AuthContextType) {
    return { items: await this.repo.listSelections(auth.tenant_id) };
  }

  @Put('selections')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_template:manage')
  async setSelection(@AuthContext() auth: AuthContextType, @Body() body: SetSelectionBody, @RequestId() requestId: string) {
    validate(typeof body?.document_type_id === 'string' && UUID_RE.test(body.document_type_id), 'document_type_id must be a uuid', requestId);
    validate(typeof body?.template_id === 'string' && UUID_RE.test(body.template_id), 'template_id must be a uuid', requestId);
    const client_id = body.client_id ?? null;
    validate(client_id === null || (typeof client_id === 'string' && UUID_RE.test(client_id)), 'client_id must be a uuid or null', requestId);
    let row: Awaited<ReturnType<TemplatesRepository['upsertSelection']>>;
    try {
      row = await this.repo.upsertSelection({
        tenant_id: auth.tenant_id,
        document_type_id: body.document_type_id,
        client_id,
        template_id: body.template_id,
        selected_by: auth.sub,
      });
    } catch (e) {
      throw toHttp(e, requestId);
    }
    await this.audit?.recordGovernance({
      action: 'selection_set',
      tenant_id: auth.tenant_id,
      actor_id: auth.sub,
      subject_id: body.template_id,
      payload: { document_type_id: body.document_type_id, client_id },
      requestId,
    });
    return row;
  }

  @Delete('selections')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequireScopes('document_template:manage')
  async clearSelection(
    @AuthContext() auth: AuthContextType,
    @Query('document_type_id') documentTypeId: string | undefined,
    @Query('client_id') clientId: string | undefined,
    @RequestId() requestId: string,
  ): Promise<void> {
    validate(typeof documentTypeId === 'string' && UUID_RE.test(documentTypeId), 'document_type_id must be a uuid', requestId);
    const client_id = clientId === undefined || clientId === '' ? null : clientId;
    validate(client_id === null || UUID_RE.test(client_id), 'client_id must be a uuid', requestId);
    const existed = await this.repo.deleteSelection(auth.tenant_id, documentTypeId as string, client_id);
    if (existed) {
      await this.audit?.recordGovernance({
        action: 'selection_cleared',
        tenant_id: auth.tenant_id,
        actor_id: auth.sub,
        subject_id: documentTypeId as string,
        payload: { document_type_id: documentTypeId as string, client_id },
        requestId,
      });
    }
  }
}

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
  Patch,
  Post,
  Query,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import { AuthContext, JwtAuthGuard, type AuthContextType } from '@aramo/auth';
import { RequireScopes, RolesGuard } from '@aramo/authorization';
import { EntitlementGuard, EntitlementRepository, RequireCapability } from '@aramo/entitlement';
import { RETIRED_FIELD_TYPES, fieldConditionIssues, fieldTypesFor, parseTemplateFieldSettings, senderFilledFieldsEnabled, type FieldCondition } from '@aramo/sign-fields';
import { isHtmlContentVersion } from '@aramo/template-content';

import { TemplatesRepository, templateContentFingerprint } from './templates.repository.js';
import { inlineRowOf, parseInlineFieldRows, sameInlineFieldSet } from './inline-fields.js';
import { RequirementsRepository } from './requirements.repository.js';
import {
  TEMPLATE_CAPABILITIES,
  TEMPLATE_TENANT_LOGO,
  type TemplateCapabilitiesPort,
  type TemplateLogoRef,
  type TemplateTenantLogoPort,
} from './template-capabilities.port.js';
import { TEMPLATE_AUDIT, type TemplateAuditPort } from './template-audit.port.js';
import { TEMPLATE_PRODUCT_KEYS, entitledTemplateProducts, visibleToTenant } from './template-products.js';
import { TEMPLATE_SYNC_REFUSALS, masterAvailable, masterIsNewer, type TemplateMasterView, type TemplateSyncRefusal } from './template-master.js';
import {
  DocumentNotFoundError,
  DocumentTypeConflictError,
  DocumentTypeNotFoundError,
  DocumentRequirementAlreadySatisfiedError,
  DocumentRequirementNotFoundError,
  TemplateBindingUnsupportedError,
  TemplateDraftAlreadyExistsError,
  TemplateImmutableError,
  TemplateNotFoundError,
  TemplatePlatformDefaultConflictError,
  TemplatePreviewRequiredError,
  TemplateInUseError,
  TemplateProductRequiredError,
  TemplateSelectionInvalidError,
  TemplateVersionNotActiveError,
  TemplateVersionNotFoundError,
} from './domain/errors.js';

const TEMPLATE_KINDS = new Set(['GENERATED', 'UPLOADED_PDF', 'HYBRID']);
// DOC-TEMPLATE-LIB-1 T-6 [TD] — a withdrawal notice stays listed this long after its
// effective date, so the Org Home banner can still explain the change.
const WITHDRAWAL_NOTICE_GRACE_DAYS = 30;
// FIELD-PARITY-1 P1-2 / P3 — the catalog's `template_documents_authoring` surface: the
// TemplateFieldDefinition CHECK (template_documents_store) minus IMAGE, retired from authoring by
// ruling R-9 (refused with details.reason field_type_retired; existing rows stay readable). Held
// equal to openapi/documents.yaml AddFieldRequest by apps/ats-service/src/tests/field-catalog-parity.spec.ts.
const FIELD_TYPES: ReadonlySet<string> = new Set(fieldTypesFor('template_documents_authoring'));
const RETIRED_TYPES: ReadonlySet<string> = new Set(RETIRED_FIELD_TYPES);
const RESOURCE_TYPES = new Set([
  'TALENT',
  'REQUISITION',
  'COMPANY',
  'SUBMITTAL',
  'OFFER',
  'PLACEMENT',
  'PURCHASE_ORDER',
  'TENANT_ORGANIZATION',
  'CONTACT',
]);
const RELATIONSHIPS = new Set(['SUBJECT', 'REGARDING', 'CLIENT', 'SUPPORTS', 'OWNER', 'ISSUER', 'COUNTERPARTY']);

function toHttp(e: unknown, requestId: string): AramoError {
  if (e instanceof TemplateNotFoundError) return new AramoError('TEMPLATE_NOT_FOUND', e.message, 404, { requestId });
  if (e instanceof TemplateVersionNotFoundError) return new AramoError('TEMPLATE_VERSION_NOT_FOUND', e.message, 404, { requestId });
  if (e instanceof TemplateVersionNotActiveError) return new AramoError('TEMPLATE_VERSION_NOT_ACTIVE', e.message, 409, { requestId });
  if (e instanceof TemplateImmutableError) return new AramoError('TEMPLATE_IMMUTABLE', e.message, 409, { requestId });
  if (e instanceof TemplateDraftAlreadyExistsError) return new AramoError('TEMPLATE_DRAFT_ALREADY_EXISTS', e.message, 409, { requestId });
  if (e instanceof TemplatePreviewRequiredError) return new AramoError('TEMPLATE_PREVIEW_REQUIRED', e.message, 409, { requestId });
  if (e instanceof TemplateBindingUnsupportedError) return new AramoError('TEMPLATE_BINDING_UNSUPPORTED', e.message, 422, { requestId });
  if (e instanceof DocumentTypeNotFoundError) return new AramoError('DOCUMENT_TYPE_NOT_FOUND', e.message, 404, { requestId });
  if (e instanceof DocumentTypeConflictError) {
    return new AramoError('DOCUMENT_TYPE_CONFLICT', e.message, 409, {
      requestId,
      details: { document_type_id: e.documentTypeId, reason: e.reason, ...e.details },
    });
  }
  if (e instanceof TemplateInUseError) {
    return new AramoError('TEMPLATE_IN_USE', e.message, 409, { requestId, details: { template_id: e.templateId, reasons: [...e.reasons] } });
  }
  if (e instanceof TemplateProductRequiredError) {
    return new AramoError('TEMPLATE_PRODUCT_REQUIRED', e.message, 422, { requestId, details: { template_id: e.templateId } });
  }
  if (e instanceof TemplatePlatformDefaultConflictError) {
    return new AramoError('TEMPLATE_PLATFORM_DEFAULT_CONFLICT', e.message, 409, {
      requestId,
      details: { template_id: e.templateId, reason: e.reason, ...e.details },
    });
  }
  if (e instanceof DocumentRequirementNotFoundError) return new AramoError('DOCUMENT_REQUIREMENT_NOT_FOUND', e.message, 404, { requestId });
  if (e instanceof DocumentRequirementAlreadySatisfiedError) return new AramoError('DOCUMENT_REQUIREMENT_ALREADY_SATISFIED', e.message, 409, { requestId });
  if (e instanceof DocumentNotFoundError) return new AramoError('DOCUMENT_NOT_FOUND', e.message, 404, { requestId });
  return e instanceof AramoError
    ? e
    : new AramoError('INTERNAL_ERROR', e instanceof Error ? e.message : String(e), 500, { requestId });
}

// DOC-TEMPLATE-LIB-1 T-2 — the same domain→HTTP mapping for the platform-tier template
// routes (apps/documents-service), so both surfaces return identical error codes.
export const templateErrorToHttp = toHttp;

// TEMPLATE-FIELDS-1 F-15 (ruling R-5) — fields inside editable content are placed by Aramo: a
// tenant copy keeps them locked (the wording around them stays editable).
function fieldsPlatformOnly(requestId: string): AramoError {
  return new AramoError('VALIDATION_ERROR', 'Fields are placed by Aramo: you can edit the wording around them, but not add, remove or change them', 422, {
    requestId,
    details: { reason: 'fields_platform_only' },
  });
}

function validate(condition: boolean, message: string, requestId: string): void {
  if (!condition) throw new AramoError('VALIDATION_ERROR', message, 400, { requestId });
}

// TEMPLATE-PRODUCT-1 §6.1 — no tenant route accepts `products` (they are server-written).
function refuseProducts(body: unknown, requestId: string): void {
  if (body !== null && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, 'products')) {
    throw new AramoError('VALIDATION_ERROR', 'products are set by Aramo and cannot be changed', 422, {
      requestId,
      details: { reason: 'products_server_owned' },
    });
  }
}

// TEMPLATE-SYNC-1 §3.6 — a sync route refusal with its stable reason (details.reason).
// not_an_adopted_template / master_not_available on a read → 404 (the compare route returns
// only the tenant's own adopted template's master); every other refusal → 409.
function syncRefused(reason: TemplateSyncRefusal, message: string, requestId: string, extra: Record<string, unknown> = {}): AramoError {
  if (reason === TEMPLATE_SYNC_REFUSALS.notAdopted) {
    return new AramoError('TEMPLATE_NOT_FOUND', message, 404, { requestId, details: { reason, ...extra } });
  }
  if (reason === TEMPLATE_SYNC_REFUSALS.draftExists) {
    return new AramoError('TEMPLATE_DRAFT_ALREADY_EXISTS', message, 409, { requestId, details: { reason, ...extra } });
  }
  return new AramoError('VALIDATION_ERROR', message, 409, { requestId, details: { reason, ...extra } });
}

interface CreateTemplateBody {
  document_type_id: string;
  name: string;
  description?: string;
  template_kind: string;
  client_id?: string;
}

// ORG-UX-1 (Directive v1.0 LOCKED §5.1) — adopt an Aramo (PLATFORM) default from the
// gallery as an independent tenant draft.
interface AdoptTemplateBody {
  library_template_id: string;
}

// Document Templates slice 1 (PO ruling 2) — rename a template (DocumentTemplate.name).
interface RenameTemplateBody {
  name: string;
}
const TEMPLATE_NAME_MAX_LENGTH = 120;

interface CreateVersionBody {
  render_schema_version: string;
  field_schema?: unknown;
  binding_schema?: unknown;
  source_artifact_id?: string;
}

// DOC-TEMPLATE-ADMIN-RTR-1 (§9) — DRAFT content update. Only the editable content is
// accepted; version_number/status/tenant_id/template_id/created_by/activated_*/retired_*
// are NOT accepted here (immutable fields are enforced by the repo, not this DTO).
interface UpdateVersionBody {
  field_schema?: unknown;
  // TEMPLATE-FIELDS-1 F-15 — a tenant may send the field rows back, but never change them.
  fields?: unknown;
  render_schema_version?: string;
  // Slice 1 B1 — admin-only notes (string|null; trimmed; ≤500; never rendered).
  internal_notes?: string | null;
}
const INTERNAL_NOTES_MAX_LENGTH = 500;

interface AddFieldBody {
  field_key: string;
  field_type: string;
  binding_key?: string;
  required?: boolean;
  page_number?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  format_rule?: string;
  signer_role?: string;
  ordinal: number;
  // FIELD-PARITY-1 P1-3 — the Sign field settings (which type takes which: the catalog).
  label?: string | null;
  group_key?: string | null;
  group_rule?: string | null;
  min_selected?: number | null;
  name_mode?: string | null;
  // FIELD-PARITY-1 P3 §6.2.
  tooltip?: string | null;
  placeholder?: string | null;
  read_only?: boolean | null;
  sender_filled?: boolean | null;
  validation?: string | null;
  font_size?: number | null;
  data_name?: string | null;
  options?: unknown;
  // FIELD-PARITY-2 B-2 — "show only when" ({ trigger_key, when, values? }).
  condition?: unknown;
}

@Controller('v1/document-templates')
@UseGuards(JwtAuthGuard, EntitlementGuard, RolesGuard)
@RequireCapability('core')
export class DocumentTemplatesController {
  constructor(
    private readonly repo: TemplatesRepository,
    // DOC-TEMPLATE-ADMIN-RTR-1 — document-type content capability (catalog + validation +
    // sample preview). Provided globally by apps/documents-service (RTR impl); @Optional so the generic
    // CRUD still works where no capability is wired.
    @Optional() @Inject(TEMPLATE_CAPABILITIES) private readonly caps?: TemplateCapabilitiesPort,
    // Amendment A1 §1 — the template audit seam (bound in apps/documents-service). @Optional so generic
    // CRUD works without it, but Discard draft REFUSES when it is absent (audit is a MUST).
    @Optional() @Inject(TEMPLATE_AUDIT) private readonly audit?: TemplateAuditPort,
    // A1 §2.4 — tenant-profile logo capture/read (bound in apps/documents-service).
    @Optional() @Inject(TEMPLATE_TENANT_LOGO) private readonly tenantLogo?: TemplateTenantLogoPort,
    // TEMPLATE-PRODUCT-1 §6.3 — E (EntitlementModule, imported by DocumentsModule: always
    // injected). Absent only when the controller is constructed directly (unit specs).
    @Inject(EntitlementRepository) private readonly entitlements?: EntitlementRepository,
  ) {}

  // §6.3 — the template products the tenant is entitled to (E ∩ {ats, sign}).
  private async entitledProducts(tenant_id: string): Promise<string[]> {
    if (this.entitlements === undefined) return [...TEMPLATE_PRODUCT_KEYS];
    return entitledTemplateProducts(await this.entitlements.getCapabilities(tenant_id));
  }

  // ORG-UX-1 §5.4 — Org template governance audit (adopt / create / approve). Written
  // after the change; the seam is non-swallowing, so a failed write is an error, never
  // silent. Absent only where no audit seam is wired (generic CRUD outside apps/documents-service).
  private async governance(
    auth: AuthContextType,
    action: 'adopted' | 'created' | 'version_activated' | 'draft_from_master' | 'master_version_kept',
    subject_id: string,
    payload: Record<string, string | number | null>,
    requestId: string,
  ): Promise<void> {
    if (this.audit === undefined) return;
    await this.audit.recordGovernance({ action, tenant_id: auth.tenant_id, actor_id: auth.sub, subject_id, payload, requestId });
  }

  // A1 / editor v2 — the version read view: the stored row + `logo` ({asset_id, mime} of
  // the frozen letterhead asset, or null). The content (incl. html) is field_schema.
  private versionView<V extends { field_schema: unknown }>(v: V): V & { logo: { asset_id: string; mime: string } | null } {
    const ref = this.caps?.logoOf(v.field_schema) ?? null;
    return { ...v, logo: ref === null ? null : { asset_id: ref.asset_id, mime: ref.mime } };
  }

  // Load the document type for a version (version -> template -> document_type_id).
  // TEMPLATE-CONTENT-2 C-17 — whether the version's content equals the Aramo default version
  // it was adopted from (same content fingerprint): such a copy activates even if the default
  // still has typed placeholders, so "Use as it is" never breaks.
  private async isUnmodifiedAdoptedCopy(tenant_id: string, versionId: string, field_schema: unknown): Promise<boolean> {
    const v = await this.repo.getVersion(tenant_id, versionId);
    const t = await this.repo.getTemplate(tenant_id, v.template_id);
    if (t.adopted_from_version_id === null || t.adopted_from_version_id === undefined) return false;
    const source = await this.repo.getPlatformVersion(t.adopted_from_version_id).catch(() => null);
    return source !== null && templateContentFingerprint(source.field_schema) === templateContentFingerprint(field_schema);
  }

  private async documentTypeForVersion(tenant_id: string, versionId: string): Promise<{ document_type_id: string; field_schema: unknown; render_schema_version: string }> {
    const v = await this.repo.getVersion(tenant_id, versionId);
    const t = await this.repo.getTemplate(tenant_id, v.template_id);
    return { document_type_id: t.document_type_id, field_schema: v.field_schema, render_schema_version: v.render_schema_version };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('document_template:author')
  async create(@AuthContext() auth: AuthContextType, @Body() body: CreateTemplateBody, @RequestId() requestId: string) {
    validate(typeof body?.document_type_id === 'string', 'document_type_id is required', requestId);
    validate(typeof body?.name === 'string' && body.name.length > 0, 'name is required', requestId);
    validate(TEMPLATE_KINDS.has(body.template_kind), 'invalid template_kind', requestId);
    // TEMPLATE-PRODUCT-1 §6.1 — a tenant template's products are written only by the server
    // (from the document type here); no tenant route accepts them.
    refuseProducts(body, requestId);
    let created: Awaited<ReturnType<TemplatesRepository['createTemplate']>>;
    try {
      created = await this.repo.createTemplate({
        tenant_id: auth.tenant_id,
        created_by: auth.sub,
        document_type_id: body.document_type_id,
        name: body.name,
        template_kind: body.template_kind,
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.client_id !== undefined ? { client_id: body.client_id } : {}),
      });
    } catch (e) {
      throw toHttp(e, requestId);
    }
    await this.governance(auth, 'created', created.id, { document_type_id: created.document_type_id }, requestId);
    return created;
  }

  // ORG-UX-1 (Directive v1.0 LOCKED §5.1, Lead Correction B) — ADOPT: Aramo gallery →
  // an independent TENANT-owned template + DRAFT v1 (a full copy of the default's current
  // content), authored by document_template:author and approved later by
  // document_template:manage. Nothing is usable until approved. adopted_from_* is
  // provenance only. A non-adoptable default (not published, withdrawn) → 409
  // TEMPLATE_SELECTION_INVALID; unknown → 404.
  @Post('adopt')
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('document_template:author')
  async adopt(@AuthContext() auth: AuthContextType, @Body() body: AdoptTemplateBody, @RequestId() requestId: string) {
    validate(typeof body?.library_template_id === 'string' && body.library_template_id.length > 0, 'library_template_id is required', requestId);
    refuseProducts(body, requestId);
    let adopted: Awaited<ReturnType<TemplatesRepository['adoptPlatformTemplate']>>;
    try {
      const source = await this.repo.findTemplateByIdOwnerAware(auth.tenant_id, body.library_template_id);
      if (source === null || source.owner_scope !== 'PLATFORM') throw new TemplateNotFoundError(body.library_template_id);
      // TEMPLATE-PRODUCT-1 §6.3 — only a default for a product the tenant holds is adoptable.
      if (!visibleToTenant(source.products, await this.entitledProducts(auth.tenant_id))) {
        throw new TemplateNotFoundError(body.library_template_id);
      }
      const caps = this.caps;
      const transform =
        caps !== undefined && (await caps.isConfigurable(source.document_type_id))
          ? (c: { render_schema_version: string; field_schema: unknown }) => caps.draftContentFrom({ document_type_id: source.document_type_id, ...c })
          : undefined;
      adopted = await this.repo.adoptPlatformTemplate({
        tenant_id: auth.tenant_id,
        library_template_id: body.library_template_id,
        created_by: auth.sub,
        ...(transform !== undefined ? { transform } : {}),
      });
    } catch (e) {
      // TEMPLATE-PRODUCT-1 §7.3 — a fixed form is never adopted (422, details.reason).
      if (e instanceof TemplateSelectionInvalidError && e.reason === 'fixed_form_not_adoptable') {
        throw new AramoError('VALIDATION_ERROR', 'An Aramo form is used as it is: it cannot be adopted', 422, { requestId, details: { reason: e.reason } });
      }
      throw toHttp(e, requestId);
    }
    await this.governance(
      auth,
      'adopted',
      adopted.template.id,
      {
        document_type_id: adopted.template.document_type_id,
        adopted_from_template_id: adopted.template.adopted_from_template_id,
        adopted_from_version_id: adopted.template.adopted_from_version_id,
      },
      requestId,
    );
    return { template: adopted.template, version: this.versionView(adopted.version) };
  }

  @Get()
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_template:read')
  async list(@AuthContext() auth: AuthContextType) {
    const rows = await this.repo.listTemplates(auth.tenant_id);
    // TEMPLATE-SYNC-1 S-3 — the server-computed `master` (null when not adopted).
    const masters = await this.repo.masterViewsForTenant(auth.tenant_id);
    return rows.map((t) => ({ ...t, master: masters.get(t.id) ?? null }));
  }

  // DOC-TEMPLATE-LIB-1 T-6 (§9; ADR-0034 D10) — the Aramo default withdrawal notices
  // that affect THIS tenant (a selection names the default, or the tenant falls back to
  // it): pending ones and ones that took effect within the last 30 days [TD grace]. Feeds
  // the Org Home banner (T-4). TEMPLATE-PRODUCT-1 §6.3 (superseding D9) — only for defaults
  // the tenant can see (products ∩ E ≠ ∅).
  // Declared before ':id' so the literal segment wins.
  @Get('notices')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_template:read')
  async notices(@AuthContext() auth: AuthContextType) {
    const rows = await this.repo.listWithdrawalNoticesForTenant({
      tenant_id: auth.tenant_id,
      grace_days: WITHDRAWAL_NOTICE_GRACE_DAYS,
    });
    // TEMPLATE-SYNC-1 S-4 (R-9) — adopted copies whose master is withdrawn (PENDING /
    // IN_EFFECT) are listed too: template_id = the copy, master_template_id = the default.
    // The legacy items keep today's shape (no master_template_id).
    const adopted = await this.repo.listAdoptedCopyWithdrawalNotices({
      tenant_id: auth.tenant_id,
      grace_days: WITHDRAWAL_NOTICE_GRACE_DAYS,
    });
    const entitled = await this.entitledProducts(auth.tenant_id);
    const adoptedNotices = adopted.filter((r) => visibleToTenant(r.products, entitled)).map((r) => ({
      template_id: r.template_id,
      master_template_id: r.master_template_id,
      name: r.name,
      document_type_id: r.document_type_id,
      products: r.products,
      withdraw_notice_at: r.withdraw_notice_at.toISOString(),
      withdraw_effective_at: r.withdraw_effective_at.toISOString(),
      status: r.in_effect ? 'IN_EFFECT' : 'PENDING',
      selected_for_client_ids: [] as Array<string | null>,
      relies_on_default: false,
      has_own_template: true,
    }));
    return {
      notices: [...rows.filter((r) => visibleToTenant(r.products, entitled)).map((r) => ({
        template_id: r.template_id,
        name: r.name,
        document_type_id: r.document_type_id,
        products: r.products,
        withdraw_notice_at: r.withdraw_notice_at.toISOString(),
        withdraw_effective_at: r.withdraw_effective_at.toISOString(),
        status: r.in_effect ? 'IN_EFFECT' : 'PENDING',
        selected_for_client_ids: r.selected_for_client_ids,
        relies_on_default: r.relies_on_default,
        has_own_template: r.has_own_template,
      })), ...adoptedNotices],
    };
  }

  @Get(':id')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_template:read')
  async get(@AuthContext() auth: AuthContextType, @Param('id') id: string, @RequestId() requestId: string) {
    try {
      const t = await this.repo.getTemplate(auth.tenant_id, id);
      // TEMPLATE-SYNC-1 S-3 — the server-computed `master` (null when not adopted).
      const masters = await this.repo.masterViewsForTenant(auth.tenant_id, { only: [t.id] });
      return { ...t, master: masters.get(t.id) ?? null };
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // Document Templates slice 1 (PO ruling 2) — save the template name on the TEMPLATE.
  // Body { name } trimmed, 1..120 chars. Tenant-scoped (unknown/cross-tenant → 404
  // TEMPLATE_NOT_FOUND). Returns the same template view GET :id returns.
  @Patch(':id')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_template:author')
  async rename(
    @AuthContext() auth: AuthContextType,
    @Param('id') id: string,
    @Body() body: RenameTemplateBody,
    @RequestId() requestId: string,
  ) {
    refuseProducts(body, requestId);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    validate(name.length > 0, 'name is required', requestId);
    validate(name.length <= TEMPLATE_NAME_MAX_LENGTH, `name must be at most ${TEMPLATE_NAME_MAX_LENGTH} characters`, requestId);
    try {
      return await this.repo.renameTemplate({ tenant_id: auth.tenant_id, id, name });
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Post(':id/versions')
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('document_template:author')
  async createVersion(
    @AuthContext() auth: AuthContextType,
    @Param('id') templateId: string,
    @Body() body: CreateVersionBody,
    @RequestId() requestId: string,
  ) {
    validate(typeof body?.render_schema_version === 'string' && body.render_schema_version.length > 0, 'render_schema_version is required', requestId);
    try {
      // TEMPLATE-CONTENT-2 C-5 / C-6 — a new draft goes through the same authoritative
      // normaliser as a PATCH (it used to be stored as sent), compared with the template's
      // current version for the downgrade guard.
      let field_schema: unknown = body.field_schema;
      // TEMPLATE-SYNC-1 S-2 — a tenant's own new version keeps the master version its current
      // version was based on (server-written, never from the body).
      const t = await this.repo.getTemplate(auth.tenant_id, templateId);
      const current = t.current_version_id === null ? null : await this.repo.getVersion(auth.tenant_id, t.current_version_id).catch(() => null);
      if (this.caps !== undefined) {
        if (await this.caps.isConfigurable(t.document_type_id)) {
          field_schema = await this.caps.normalizeDraftContent({
            document_type_id: t.document_type_id,
            render_schema_version: body.render_schema_version,
            field_schema: body.field_schema,
            existing_field_schema: current?.field_schema ?? null,
            requestId,
            // TEMPLATE-FIELDS-1 F-15 — a new tenant version starts with no field rows.
            fields: [],
            owner: 'TENANT',
          });
        }
      }
      return await this.repo.createVersion({
        tenant_id: auth.tenant_id,
        template_id: templateId,
        render_schema_version: body.render_schema_version,
        field_schema,
        binding_schema: body.binding_schema,
        source_artifact_id: body.source_artifact_id,
        based_on_platform_version_id: current?.based_on_platform_version_id ?? null,
        created_by: auth.sub,
      });
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // DOC-TEMPLATE-ADMIN-RTR-1 (§8) — open a new editable DRAFT (vN+1) by COPYING the
  // template's current ACTIVE content as the starting point (the backend owns the copy).
  // One-DRAFT guarded (§41): if a DRAFT is already open, 409 TEMPLATE_DRAFT_ALREADY_EXISTS.
  @Post(':id/draft')
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('document_template:author')
  async createDraft(@AuthContext() auth: AuthContextType, @Param('id') templateId: string, @RequestId() requestId: string) {
    try {
      const t = await this.repo.getTemplate(auth.tenant_id, templateId);
      const caps = this.caps;
      const transform =
        caps !== undefined && (await caps.isConfigurable(t.document_type_id))
          ? (c: { render_schema_version: string; field_schema: unknown }) => caps.draftContentFrom({ document_type_id: t.document_type_id, ...c })
          : undefined;
      return this.versionView(
        await this.repo.createDraftFromActive({ tenant_id: auth.tenant_id, template_id: templateId, created_by: auth.sub, ...(transform !== undefined ? { transform } : {}) }),
      );
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // ── TEMPLATE-SYNC-1 (Directive v1.0 LOCKED) S-5, S-7, S-8 ────────────────────────────
  // §0 (amends ORG-UX-1 §5.1 and ADR-0034 D3): a tenant may COMPARE the master's CURRENT
  // published version with its own adopted copy and start a draft from it. Earlier master
  // versions are never shown. Nothing here changes the copy: an update is a new DRAFT that the
  // company previews and approves (the normal preview + activate steps).

  // The master's current version content, in the editable form a draft starts from (an old
  // rtr-generated-v1 master converted as Adopt converts it).
  private async masterStartContent(document_type_id: string, v: { render_schema_version: string; field_schema: unknown }) {
    const base = {
      render_schema_version: v.render_schema_version,
      field_schema: v.field_schema === null ? null : (JSON.parse(JSON.stringify(v.field_schema)) as unknown),
    };
    const caps = this.caps;
    if (caps === undefined || !(await caps.isConfigurable(document_type_id))) return base;
    return caps.draftContentFrom({ document_type_id, ...base });
  }

  // S-5 (R-6) — the master's CURRENT version stored content (render_schema_version, title,
  // html, signing roles) for the tenant's own adopted template only; 404 otherwise.
  @Get(':id/master')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_template:read')
  async masterContent(@AuthContext() auth: AuthContextType, @Param('id') templateId: string, @RequestId() requestId: string) {
    try {
      const { template, master } = await this.repo.adoptedCopyWithMaster(auth.tenant_id, templateId);
      if (template.adopted_from_template_id === null) {
        throw syncRefused(TEMPLATE_SYNC_REFUSALS.notAdopted, 'This template was not adopted from an Aramo template', requestId);
      }
      if (master === null || master.current_version_id === null) {
        throw new AramoError('TEMPLATE_NOT_FOUND', 'The Aramo template is no longer available', 404, {
          requestId,
          details: { reason: TEMPLATE_SYNC_REFUSALS.masterNotAvailable },
        });
      }
      const v = await this.repo.getPlatformVersion(master.current_version_id);
      const content = await this.masterStartContent(template.document_type_id, v);
      const fs = (content.field_schema ?? null) as Record<string, unknown> | null;
      return {
        template_id: template.id,
        master_template_id: master.id,
        version_id: v.id,
        version_number: v.version_number,
        render_schema_version: content.render_schema_version,
        title: typeof fs?.['title'] === 'string' ? fs['title'] : null,
        html: typeof fs?.['html'] === 'string' ? fs['html'] : null,
        signing: fs?.['signing'] ?? null,
      };
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // S-7 (R-2) — "Start a draft from the new version": the template's next DRAFT with the
  // master's current content and signing roles, the company's letterhead logo carried over
  // from its current version, the master version's field rows copied (as Adopt does) and
  // based_on_platform_version_id = that master version. Normalised through
  // normalizeDraftContent. One-DRAFT rule: an open draft is refused draft_exists.
  @Post(':id/draft-from-master')
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('document_template:author')
  async draftFromMaster(@AuthContext() auth: AuthContextType, @Param('id') templateId: string, @RequestId() requestId: string) {
    try {
      const now = new Date();
      const { template, master } = await this.repo.adoptedCopyWithMaster(auth.tenant_id, templateId);
      if (template.adopted_from_template_id === null) {
        throw syncRefused(TEMPLATE_SYNC_REFUSALS.notAdopted, 'This template was not adopted from an Aramo template', requestId);
      }
      if (!masterAvailable(master, now)) {
        throw syncRefused(TEMPLATE_SYNC_REFUSALS.masterNotAvailable, 'The Aramo template is no longer available', requestId);
      }
      const view = (await this.repo.masterViewsForTenant(auth.tenant_id, { only: [template.id], now })).get(template.id);
      if (view === undefined || !masterIsNewer(view.current_version_number, view.based_on_version_number)) {
        throw syncRefused(TEMPLATE_SYNC_REFUSALS.alreadyCurrent, 'Your template is already based on the current Aramo version', requestId);
      }
      const mv = await this.repo.getPlatformVersion(master.current_version_id);
      const current = template.current_version_id === null ? null : await this.repo.getVersion(auth.tenant_id, template.current_version_id).catch(() => null);
      const start = await this.masterStartContent(template.document_type_id, mv);
      let field_schema: unknown = start.field_schema;
      const caps = this.caps;
      if (caps !== undefined && (await caps.isConfigurable(template.document_type_id))) {
        // The master's own content and roles (no `signing` in the master ⇒ none): normalised
        // with no existing content, so nothing of the copy's wording or roles is mixed in.
        const raw = field_schema !== null && typeof field_schema === 'object' && !Array.isArray(field_schema) ? (field_schema as Record<string, unknown>) : {};
        field_schema = await caps.normalizeDraftContent({
          document_type_id: template.document_type_id,
          render_schema_version: start.render_schema_version,
          field_schema: Object.prototype.hasOwnProperty.call(raw, 'signing') ? raw : { ...raw, signing: null },
          existing_field_schema: null,
          requestId,
          // TEMPLATE-FIELDS-1 F-3 — the master's inline markers are checked against the master
          // version's own field rows, the rows this draft copies (createDraftFromPlatformVersion);
          // without them every marker of a master with fields was refused (field_marker_mismatch).
          fields: (await this.repo.listPlatformFields(mv.id)).map(inlineRowOf),
          owner: 'TENANT',
        });
        // The company's letterhead logo carries over from its current version (server-owned).
        const logo = current === null ? null : caps.logoOf(current.field_schema);
        const isHtml = field_schema !== null && typeof field_schema === 'object' && typeof (field_schema as Record<string, unknown>)['html'] === 'string';
        if (logo !== null && isHtml) field_schema = caps.withLogo(field_schema, logo, requestId);
      }
      let created: Awaited<ReturnType<TemplatesRepository['createDraftFromPlatformVersion']>>;
      try {
        created = await this.repo.createDraftFromPlatformVersion({
          tenant_id: auth.tenant_id,
          template_id: template.id,
          platform_version_id: mv.id,
          render_schema_version: start.render_schema_version,
          field_schema,
          internal_notes: current?.internal_notes ?? null,
          created_by: auth.sub,
        });
      } catch (e) {
        if (e instanceof TemplateDraftAlreadyExistsError) {
          throw syncRefused(TEMPLATE_SYNC_REFUSALS.draftExists, 'This template already has a draft. Discard it to start a draft from the new version.', requestId, {
            version_id: e.draftVersionId,
          });
        }
        throw e;
      }
      await this.governance(
        auth,
        'draft_from_master',
        template.id,
        {
          template_id: template.id,
          version_id: created.version.id,
          version_number: created.version.version_number,
          master_template_id: master.id,
          master_version_id: mv.id,
          master_version_number: mv.version_number,
        },
        requestId,
      );
      return this.versionView(created.version);
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // S-8 (R-8) — "Keep my version": recorded for the master's CURRENT version only, so the
  // notice hides for it and shows again when a later master version is published.
  @Post(':id/keep-version')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_template:manage')
  async keepVersion(@AuthContext() auth: AuthContextType, @Param('id') templateId: string, @RequestId() requestId: string) {
    try {
      const { template, master } = await this.repo.adoptedCopyWithMaster(auth.tenant_id, templateId);
      if (template.adopted_from_template_id === null) {
        throw syncRefused(TEMPLATE_SYNC_REFUSALS.notAdopted, 'This template was not adopted from an Aramo template', requestId);
      }
      if (master === null || master.current_version_id === null) {
        throw syncRefused(TEMPLATE_SYNC_REFUSALS.masterNotAvailable, 'The Aramo template is no longer available', requestId);
      }
      const before = (await this.repo.masterViewsForTenant(auth.tenant_id, { only: [template.id] })).get(template.id);
      if (before === undefined || !masterIsNewer(before.current_version_number, before.based_on_version_number)) {
        throw syncRefused(TEMPLATE_SYNC_REFUSALS.alreadyCurrent, 'Your template is already based on the current Aramo version', requestId);
      }
      const updated = await this.repo.keepPlatformVersion({ tenant_id: auth.tenant_id, template_id: template.id, platform_version_id: master.current_version_id });
      await this.governance(
        auth,
        'master_version_kept',
        template.id,
        {
          template_id: template.id,
          master_template_id: master.id,
          master_version_id: master.current_version_id,
          master_version_number: before.current_version_number,
        },
        requestId,
      );
      const after = (await this.repo.masterViewsForTenant(auth.tenant_id, { only: [template.id] })).get(template.id) ?? null;
      return { ...updated, master: after satisfies TemplateMasterView | null };
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Get(':id/versions')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_template:read')
  async listVersions(@AuthContext() auth: AuthContextType, @Param('id') templateId: string, @RequestId() requestId: string) {
    try {
      return (await this.repo.listVersions(auth.tenant_id, templateId)).map((v) => this.versionView(v));
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // DOC-TEMPLATE-ADMIN-RTR-1 (§36) — single version-detail read (content + provenance +
  // the preview-gate markers), the admin editor's load. Tenant-scoped; read scope.
  @Get('versions/:versionId')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_template:read')
  async getVersion(@AuthContext() auth: AuthContextType, @Param('versionId') versionId: string, @RequestId() requestId: string) {
    try {
      return this.versionView(await this.repo.getVersion(auth.tenant_id, versionId));
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // DOC-TEMPLATE-ADMIN-RTR-1 (§9) — update a DRAFT version's editable content. DRAFT-only
  // (ACTIVE/RETIRED -> TEMPLATE_IMMUTABLE); editing re-arms the §18 preview gate. Binding-
  // catalog validation (§14) is enforced authoritatively at activation (the RTR validator
  // port, T2); this route owns the generic content write.
  @Patch('versions/:versionId')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_template:author')
  async updateVersion(
    @AuthContext() auth: AuthContextType,
    @Param('versionId') versionId: string,
    @Body() body: UpdateVersionBody,
    @RequestId() requestId: string,
  ) {
    const hasContent = body !== null && body !== undefined && 'field_schema' in body;
    const hasNotes = body !== null && body !== undefined && 'internal_notes' in body;
    validate(hasContent || hasNotes, 'field_schema or internal_notes is required', requestId);
    let internal_notes: string | null | undefined;
    if (hasNotes) {
      const raw = body.internal_notes;
      validate(raw === null || typeof raw === 'string', 'internal_notes must be a string or null', requestId);
      const trimmed = raw === null || raw === undefined ? '' : raw.trim();
      validate(trimmed.length <= INTERNAL_NOTES_MAX_LENGTH, `internal_notes must be at most ${INTERNAL_NOTES_MAX_LENGTH} characters`, requestId);
      internal_notes = trimmed.length === 0 ? null : trimmed;
    }
    try {
      let field_schema: unknown = hasContent ? body.field_schema : undefined;
      // A1 §2.2 — authoritative server-side sanitisation of sanitised content versions
      // (rtr-html-v1): the stored + returned html is the allowlist re-serialisation.
      if (hasContent && this.caps !== undefined) {
        const existing = await this.repo.getVersion(auth.tenant_id, versionId);
        if (existing.status !== 'DRAFT') throw new TemplateImmutableError(versionId);
        const t = await this.repo.getTemplate(auth.tenant_id, existing.template_id);
        if (await this.caps.isConfigurable(t.document_type_id)) {
          // TEMPLATE-FIELDS-1 F-15 — the copy's field rows are locked: the content must keep every
          // marker, and rows sent back must equal the stored ones (type, role, settings).
          const rows = (await this.repo.listFields(auth.tenant_id, versionId)).map(inlineRowOf);
          if (body.fields !== undefined) {
            const sent = parseInlineFieldRows(body.fields, { sender_filled_enabled: true });
            if (!sent.ok || !sameInlineFieldSet(rows, sent.rows)) throw fieldsPlatformOnly(requestId);
          }
          field_schema = await this.caps.normalizeDraftContent({
            document_type_id: t.document_type_id,
            render_schema_version: body.render_schema_version ?? existing.render_schema_version,
            field_schema: body.field_schema,
            existing_field_schema: existing.field_schema,
            requestId,
            fields: rows,
            owner: 'TENANT',
          });
        }
      }
      return this.versionView(
        await this.repo.updateDraftVersion({
          tenant_id: auth.tenant_id,
          version_id: versionId,
          ...(hasContent ? { field_schema } : {}),
          render_schema_version: body.render_schema_version,
          ...(internal_notes !== undefined ? { internal_notes } : {}),
        }),
      );
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // Document Templates slice 1 (B) / Amendment A1 §1 — discard the open DRAFT version
  // (204). DRAFT-only (ACTIVE/RETIRED → 409 TEMPLATE_IMMUTABLE); tenant-scoped (404
  // otherwise). The template's current_version_id / ACTIVE version are unchanged.
  // A1 §1: the template audit event (actor, version, time) is written FIRST and must
  // succeed — no audit, no discard. (A concurrent activation between the audit write and
  // the status-guarded delete is refused 409; the audit row then records a discard
  // request that did not complete — the only non-atomic edge of a cross-schema write.)
  @Delete('versions/:versionId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequireScopes('document_template:author')
  async deleteDraft(@AuthContext() auth: AuthContextType, @Param('versionId') versionId: string, @RequestId() requestId: string): Promise<void> {
    try {
      const v = await this.repo.getVersion(auth.tenant_id, versionId);
      if (v.status !== 'DRAFT') throw new TemplateImmutableError(versionId);
      if (this.audit === undefined) {
        throw new AramoError('INTERNAL_ERROR', 'template audit is not configured; draft discard refused', 500, { requestId });
      }
      await this.audit.recordDraftDiscarded({
        tenant_id: auth.tenant_id,
        actor_id: auth.sub,
        template_id: v.template_id,
        version_id: v.id,
        version_number: v.version_number,
        requestId,
      });
      await this.repo.deleteDraftVersion({ tenant_id: auth.tenant_id, version_id: versionId });
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // DOC-TEMPLATE-ADMIN-RTR-1 (§17) — fixed-sample preview of the CURRENT draft content
  // (validates + substitutes safe sample values; creates NO business Document/envelope).
  // Recording the preview arms the §18 activation gate for exactly this content.
  @Post('versions/:versionId/preview')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_template:author')
  async previewVersion(@AuthContext() auth: AuthContextType, @Param('versionId') versionId: string, @RequestId() requestId: string) {
    try {
      const ctx = await this.documentTypeForVersion(auth.tenant_id, versionId);
      validate(this.caps !== undefined && (await this.caps.isConfigurable(ctx.document_type_id)), 'this document type is not configurable', requestId);
      const fields = (await this.repo.listFields(auth.tenant_id, versionId)).map(inlineRowOf);
      const preview = await this.caps!.renderSamplePreview({ ...ctx, requestId, fields });
      await this.repo.recordPreview({ tenant_id: auth.tenant_id, version_id: versionId });
      return preview;
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // DOC-TEMPLATE-ADMIN-RTR-1 (§15) — the governed Insert-field catalog for a template's
  // document type (the single source the editor's Insert menu is generated from; §14).
  @Get(':id/allowed-bindings')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_template:read')
  async allowedBindings(@AuthContext() auth: AuthContextType, @Param('id') templateId: string, @RequestId() requestId: string) {
    try {
      const t = await this.repo.getTemplate(auth.tenant_id, templateId);
      const configurable = (await this.caps?.isConfigurable(t.document_type_id)) === true;
      // A1 §2.4 — whether the Tenant profile has a logo the editor can add (+ the name the
      // letterhead shows beside it).
      const tenant_logo =
        configurable && this.tenantLogo !== undefined ? await this.tenantLogo.info(auth.tenant_id) : { available: false, tenant_name: null };
      return { bindings: (await this.caps?.listAllowedBindings(t.document_type_id)) ?? [], tenant_logo };
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // A1 §2.4 — capture the Tenant profile logo for a DRAFT: fetched ONCE here (https,
  // 5 s, 1 MB, PNG/JPEG magic bytes), frozen as a TemplateAsset (bytes in documents object
  // storage; sha256 + locator on the asset row), referenced from the version content and
  // placed as the first content node. Editing content re-arms the preview gate.
  @Post('versions/:versionId/logo')
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('document_template:author')
  async captureLogo(@AuthContext() auth: AuthContextType, @Param('versionId') versionId: string, @RequestId() requestId: string) {
    try {
      const { v, caps } = await this.logoContext(auth.tenant_id, versionId, requestId);
      if (this.tenantLogo === undefined) {
        throw new AramoError('INTERNAL_ERROR', 'tenant logo capture is not configured', 500, { requestId });
      }
      const captured = await this.tenantLogo.capture({ tenant_id: auth.tenant_id, requestId });
      const asset = await this.repo.createAsset({
        tenant_id: auth.tenant_id,
        asset_kind: 'LOGO',
        sha256: captured.sha256,
        mime_type: captured.mime,
        storage_provider: captured.storage_provider,
        storage_locator: captured.storage_locator,
        name: 'tenant.logo',
        created_by: auth.sub,
      });
      const ref: TemplateLogoRef = { asset_id: asset.id, sha256: captured.sha256, mime: captured.mime };
      await this.repo.updateDraftVersion({ tenant_id: auth.tenant_id, version_id: versionId, field_schema: caps.withLogo(v.field_schema, ref, requestId) });
      return { asset_id: asset.id, sha256: captured.sha256, mime: captured.mime };
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // A1 §2.4 — remove the logo from a DRAFT (the reference AND the logo node). The asset
  // row is kept (an ACTIVE/RETIRED version may still reference it). 204.
  @Delete('versions/:versionId/logo')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequireScopes('document_template:author')
  async removeLogo(@AuthContext() auth: AuthContextType, @Param('versionId') versionId: string, @RequestId() requestId: string): Promise<void> {
    try {
      const { v, caps } = await this.logoContext(auth.tenant_id, versionId, requestId);
      await this.repo.updateDraftVersion({ tenant_id: auth.tenant_id, version_id: versionId, field_schema: caps.withLogo(v.field_schema, null, requestId) });
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // A1 §2.4 — the frozen logo bytes of a version (any status) for the editor letterhead.
  @Get('versions/:versionId/logo/content')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_template:read')
  async logoContent(@AuthContext() auth: AuthContextType, @Param('versionId') versionId: string, @RequestId() requestId: string): Promise<StreamableFile> {
    try {
      const v = await this.repo.getVersion(auth.tenant_id, versionId);
      const ref = this.caps?.logoOf(v.field_schema) ?? null;
      const asset = ref === null ? null : await this.repo.findAssetById(auth.tenant_id, ref.asset_id);
      if (ref === null || asset === null || this.tenantLogo === undefined) {
        throw new AramoError('TEMPLATE_VERSION_NOT_FOUND', 'this version has no logo', 404, { requestId, details: { reason: 'no_logo' } });
      }
      const bytes = await this.tenantLogo.read({ storage_locator: asset.storage_locator, requestId });
      return new StreamableFile(bytes, { type: asset.mime_type, length: bytes.byteLength });
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  private async logoContext(tenant_id: string, versionId: string, requestId: string) {
    const v = await this.repo.getVersion(tenant_id, versionId);
    if (v.status !== 'DRAFT') throw new TemplateImmutableError(versionId);
    const t = await this.repo.getTemplate(tenant_id, v.template_id);
    const caps = this.caps;
    if (caps === undefined || !(await caps.isConfigurable(t.document_type_id))) {
      throw new AramoError('VALIDATION_ERROR', 'this document type does not support a logo', 400, { requestId });
    }
    return { v, caps };
  }

  @Post('versions/:versionId/activate')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_template:manage')
  async activate(@AuthContext() auth: AuthContextType, @Param('versionId') versionId: string, @RequestId() requestId: string) {
    try {
      // §14/§19 — closed-binding + non-empty content validation (authoritative; backend,
      // not FE). A non-configurable type is a no-op. Then the repo enforces the §18 preview
      // gate + §21 actor + the DRAFT->ACTIVE transition.
      if (this.caps !== undefined) {
        const ctx = await this.documentTypeForVersion(auth.tenant_id, versionId);
        const unmodified_adopted_copy = await this.isUnmodifiedAdoptedCopy(auth.tenant_id, versionId, ctx.field_schema);
        // TEMPLATE-FIELDS-1 F-3 / F-6 / F-9 re-checked; F-17 an `ats` template cannot have inline fields.
        const fields = (await this.repo.listFields(auth.tenant_id, versionId)).map(inlineRowOf);
        const products = (await this.repo.getTemplate(auth.tenant_id, (await this.repo.getVersion(auth.tenant_id, versionId)).template_id)).products ?? [];
        await this.caps.validateDraftContent({ ...ctx, requestId, unmodified_adopted_copy, fields, products });
      }
      const activated = await this.repo.activateVersion({ tenant_id: auth.tenant_id, version_id: versionId, actor_id: auth.sub });
      await this.governance(
        auth,
        'version_activated',
        versionId,
        { template_id: activated.template_id, version_number: activated.version_number },
        requestId,
      );
      return activated;
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Post('versions/:versionId/fields')
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('document_template:author')
  async addField(
    @AuthContext() auth: AuthContextType,
    @Param('versionId') versionId: string,
    @Body() body: AddFieldBody,
    @RequestId() requestId: string,
  ) {
    validate(typeof body?.field_key === 'string' && body.field_key.length > 0, 'field_key is required', requestId);
    if (RETIRED_TYPES.has(body?.field_type)) {
      throw new AramoError('VALIDATION_ERROR', `${body.field_type} fields can no longer be added`, 400, { requestId, details: { field: 'field_type', reason: 'field_type_retired' } });
    }
    validate(FIELD_TYPES.has(body.field_type), 'invalid field_type', requestId);
    validate(typeof body?.ordinal === 'number', 'ordinal is required', requestId);
    // TEMPLATE-FIELDS-1 F-15 — editable (html) content places its fields in the text, on the
    // platform only; a tenant never adds one.
    try {
      const v = await this.repo.getVersion(auth.tenant_id, versionId);
      if (isHtmlContentVersion(v.render_schema_version)) throw fieldsPlatformOnly(requestId);
    } catch (e) {
      throw toHttp(e, requestId);
    }
    // FIELD-PARITY-1 P1-3 / P3 — a setting the type does not take is refused with a named reason
    // (the same reasons as Sign's sender API), never stored or dropped. A sender-filled field
    // (S-5) is refused while SIGN_SENDER_FILLED_FIELDS_ENABLED is off (dark, ruling R-3).
    const parsed = parseTemplateFieldSettings(body as unknown as Record<string, unknown>, body.field_type, { sender_filled_enabled: senderFilledFieldsEnabled(process.env) });
    if (!parsed.ok) {
      throw new AramoError('VALIDATION_ERROR', parsed.refusal.message, 400, {
        requestId,
        details: { field: parsed.refusal.setting, reason: parsed.refusal.reason },
      });
    }
    // FIELD-PARITY-2 B-3 — the one cross-field rule over the version's fields with the new one
    // (the trigger exists by key, the same signer role, the rule fits its type, the values are its
    // choices, no cycle, depth ≤ 3). The unconditional-SIGNATURE rule (C-6) needs the whole set,
    // including a drawn signature block, so it is checked when the template is carried (B-9).
    if (parsed.settings.condition !== null) {
      let existing: Awaited<ReturnType<TemplatesRepository['listFields']>>;
      try {
        existing = await this.repo.listFields(auth.tenant_id, versionId);
      } catch (e) {
        throw toHttp(e, requestId);
      }
      const all = [
        ...existing.map((f) => ({ field_key: f.field_key, field_type: f.field_type, signer: f.signer_role, condition: (f.condition ?? null) as FieldCondition | null, options: (f.options ?? null) as { choices?: { value: string }[] } | null, sender_filled: f.sender_filled })),
        { field_key: body.field_key, field_type: body.field_type, signer: body.signer_role ?? null, condition: parsed.settings.condition, options: parsed.settings.options, sender_filled: parsed.settings.sender_filled },
      ];
      const [issue] = fieldConditionIssues(all, { requireUnconditionalSignature: false });
      if (issue !== undefined) {
        throw new AramoError('VALIDATION_ERROR', issue.message, 400, {
          requestId,
          details: { field: issue.reason === 'field_key_duplicate' ? 'field_key' : 'condition', reason: issue.reason },
        });
      }
    }
    try {
      return await this.repo.addField({ tenant_id: auth.tenant_id, template_version_id: versionId, ...body, ...parsed.settings });
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Get('versions/:versionId/fields')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_template:read')
  async listFields(@AuthContext() auth: AuthContextType, @Param('versionId') versionId: string, @RequestId() requestId: string) {
    try {
      return await this.repo.listFields(auth.tenant_id, versionId);
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }
}

interface CreateRequirementBody {
  document_type_id: string;
  resource_type: string;
  resource_id: string;
  relationship?: string;
}

@Controller('v1/document-requirements')
@UseGuards(JwtAuthGuard, EntitlementGuard, RolesGuard)
@RequireCapability('core')
export class DocumentRequirementsController {
  constructor(private readonly repo: RequirementsRepository) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('document_requirement:manage')
  async create(@AuthContext() auth: AuthContextType, @Body() body: CreateRequirementBody, @RequestId() requestId: string) {
    validate(typeof body?.document_type_id === 'string', 'document_type_id is required', requestId);
    validate(RESOURCE_TYPES.has(body?.resource_type), `invalid resource_type ${body?.resource_type}`, requestId);
    validate(typeof body?.resource_id === 'string', 'resource_id is required', requestId);
    if (body.relationship !== undefined) {
      validate(RELATIONSHIPS.has(body.relationship), `invalid relationship ${body.relationship}`, requestId);
    }
    try {
      return await this.repo.createRequirement({ tenant_id: auth.tenant_id, created_by: auth.sub, ...body });
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Get()
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_requirement:read')
  async list(
    @AuthContext() auth: AuthContextType,
    @Query('resource_type') resourceType?: string,
    @Query('resource_id') resourceId?: string,
  ) {
    return this.repo.listRequirements(auth.tenant_id, { resource_type: resourceType, resource_id: resourceId });
  }

  @Get(':id/check')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_requirement:read')
  async check(@AuthContext() auth: AuthContextType, @Param('id') id: string, @RequestId() requestId: string) {
    try {
      return await this.repo.checkRequirement(auth.tenant_id, id);
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Post(':id/satisfy')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_requirement:manage')
  async satisfy(
    @AuthContext() auth: AuthContextType,
    @Param('id') id: string,
    @Body() body: { document_id: string },
    @RequestId() requestId: string,
  ) {
    validate(typeof body?.document_id === 'string', 'document_id is required', requestId);
    try {
      return await this.repo.satisfyRequirement({ tenant_id: auth.tenant_id, id, document_id: body.document_id, actor_id: auth.sub });
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Post(':id/waive')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_requirement:manage')
  async waive(
    @AuthContext() auth: AuthContextType,
    @Param('id') id: string,
    @Body() body: { reason: string },
    @RequestId() requestId: string,
  ) {
    validate(typeof body?.reason === 'string' && body.reason.length > 0, 'reason is required', requestId);
    try {
      return await this.repo.waiveRequirement({ tenant_id: auth.tenant_id, id, reason: body.reason, actor_id: auth.sub });
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }
}

interface CreatePacketBody {
  packet_type: string;
  title: string;
}

interface AddPacketItemBody {
  document_id: string;
  sequence: number;
  required?: boolean;
}

@Controller('v1/document-packets')
@UseGuards(JwtAuthGuard, EntitlementGuard, RolesGuard)
@RequireCapability('core')
export class DocumentPacketsController {
  constructor(private readonly repo: TemplatesRepository) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('document:create')
  async create(@AuthContext() auth: AuthContextType, @Body() body: CreatePacketBody, @RequestId() requestId: string) {
    validate(typeof body?.packet_type === 'string' && body.packet_type.length > 0, 'packet_type is required', requestId);
    validate(typeof body?.title === 'string' && body.title.length > 0, 'title is required', requestId);
    return this.repo.createPacket({ tenant_id: auth.tenant_id, created_by: auth.sub, ...body });
  }

  @Get()
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document:read')
  async list(@AuthContext() auth: AuthContextType) {
    return this.repo.listPackets(auth.tenant_id);
  }

  @Get(':id')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document:read')
  async get(@AuthContext() auth: AuthContextType, @Param('id') id: string, @RequestId() requestId: string) {
    try {
      return await this.repo.getPacket(auth.tenant_id, id);
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Post(':id/items')
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('document:create')
  async addItem(
    @AuthContext() auth: AuthContextType,
    @Param('id') packetId: string,
    @Body() body: AddPacketItemBody,
    @RequestId() requestId: string,
  ) {
    validate(typeof body?.document_id === 'string', 'document_id is required', requestId);
    validate(typeof body?.sequence === 'number', 'sequence is required', requestId);
    try {
      return await this.repo.addPacketItem({
        tenant_id: auth.tenant_id,
        packet_id: packetId,
        document_id: body.document_id,
        sequence: body.sequence,
        required: body.required,
      });
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }
}

import { createHash } from 'node:crypto';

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
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import { AuthContext, JwtAuthGuard, type AuthContextType } from '@aramo/auth';
import { RequireScopes, RolesGuard } from '@aramo/authorization';
import {
  TEMPLATE_AUDIT,
  TEMPLATE_CAPABILITIES,
  TEMPLATE_PRODUCT_KEYS,
  TEMPLATE_VARIABLE_DATA_TYPES,
  TemplateVariableKeyConflictError,
  TemplateVariableNotFoundError,
  TemplateVariablesRepository,
  TemplatesRepository,
  templateErrorToHttp,
  type TemplateAuditPort,
  type TemplateCapabilitiesPort,
  type TemplateVariableDataType,
  type TemplateVariableRow,
  type UpdateTemplateVariableInput,
  isTemplateProductKey,
  type TemplateProductKey,
  inlineRowOf,
  parseInlineFieldRows,
  type InlineFieldRowInput,
} from '@aramo/documents';
import { senderFilledFieldsEnabled } from '@aramo/sign-fields';
import { CONTENT_MAX_BYTES_V2, CURRENT_HTML_CONTENT_VERSION, placeholderKeysIn } from '@aramo/template-content';

import { convertDocx } from './word-import/docx-to-content.js';
import { blockCounts } from './word-import/map-word-html.js';
import { WORD_IMPORT_FILENAME_MAX, WORD_IMPORT_MAX_FILE_BYTES, WordImportRefusedError } from './word-import/word-import.constants.js';

// DOC-TEMPLATE-LIB-1 T-2 (§6.1, §8.1; ADR-0034 D2/D3/D7/D9, §4 rule 2) — the PLATFORM-tier
// authoring surface for Aramo default document templates + the Aramo template variable
// catalog. Served under /platform (nginx routes /platform/document-templates and
// /platform/template-variables to ats-service:3000; everything else under /platform stays with
// platform-admin).
//
// AuthZ posture copies SkillGovernanceController (AUTHZ-2): class-level
// @UseGuards(JwtAuthGuard, RolesGuard); per-route @RequireScopes('platform:document_
// template:*'); per-route consumer_type === 'platform' assertion (the DDR §13.1 tripwire
// app-side — a tenant token never satisfies a platform route). Reads → :read;
// writes → :manage. These are the ONLY routes that write PLATFORM template rows or the
// variable catalog: the tenant routes (/v1/document-templates) are tenant_id-scoped and
// cannot match a PLATFORM row (tenant_id NULL).
//
// THIN boundary: shape validation + tier/scope assertion, then the SAME repository
// primitives the tenant admin flow uses (DRAFT one-per-template, §18 preview gate via
// content_fingerprint, publish = activate which retires the prior ACTIVE version) and
// the SAME TEMPLATE_CAPABILITIES port (catalog-driven closed-binding validation,
// fixed-sample preview, html sanitisation). Selection/resolution is T-3.
//
// T-6 (§9; ADR-0034 D10) — withdrawal: POST :id/withdraw publishes a withdrawal (notice
// now, effective now + notice_days, default 7) and POST :id/withdraw/cancel cancels a
// pending one. Each writes a GLOBAL audit event (TEMPLATE_AUDIT port → identity audit
// ledger, tenant_id NULL) BEFORE the state change; a failed audit write refuses it.
//
// TEMPLATE-PRODUCT-1 §3 — delete what was never published: DELETE versions/:versionId
// discards a DRAFT version, DELETE :id deletes a never-published, unreferenced default.
// Each writes a GLOBAL audit event BEFORE the delete through the same port; refused (500)
// when the port is absent. A published version is only ever withdrawn (D10).

const TEMPLATE_KINDS = new Set(['GENERATED', 'UPLOADED_PDF', 'HYBRID']);
const NAME_MAX = 120;
const DESCRIPTION_MAX = 500;
const INTERNAL_NOTES_MAX = 500;
// Catalog key = the token stored in template content: dotted lower-snake segments
// (e.g. talent.full_name). Immutable once created.
const VARIABLE_KEY = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const VARIABLE_KEY_MAX = 64;
const LABEL_MAX = 80;
const SAMPLE_MAX = 2000;
// Withdrawal notice (§9: N default 7, set per withdrawal). 0 = effective immediately.
// Upper bound 365 [TD] — a notice longer than a year is not a withdrawal.
const DEFAULT_NOTICE_DAYS = 7;
const MAX_NOTICE_DAYS = 365;
const WITHDRAW_REASON_MAX = 500;

export interface PlatformTemplateVersionSummary {
  id: string;
  version_number: number;
  status: string;
  activated_at: Date | null;
}

export interface PlatformTemplateView {
  id: string;
  owner_scope: string;
  document_type_id: string;
  name: string;
  description: string | null;
  template_kind: string;
  status: string;
  products: string[];
  current_version: PlatformTemplateVersionSummary | null;
  draft_version_id: string | null;
  withdraw_notice_at: Date | null;
  withdraw_effective_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface TemplateRow {
  id: string;
  owner_scope: string;
  document_type_id: string;
  name: string;
  description: string | null;
  template_kind: string;
  status: string;
  products: string[] | null;
  current_version_id: string | null;
  withdraw_notice_at: Date | null;
  withdraw_effective_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

function toTemplateView(
  t: TemplateRow,
  versions: ReadonlyArray<{ id: string; version_number: number; status: string; activated_at: Date | null }>,
): PlatformTemplateView {
  const current = t.current_version_id === null ? undefined : versions.find((v) => v.id === t.current_version_id);
  const draft = versions.find((v) => v.status === 'DRAFT');
  return {
    id: t.id,
    owner_scope: t.owner_scope,
    document_type_id: t.document_type_id,
    name: t.name,
    description: t.description,
    template_kind: t.template_kind,
    status: t.status,
    products: t.products ?? [],
    current_version:
      current === undefined
        ? null
        : { id: current.id, version_number: current.version_number, status: current.status, activated_at: current.activated_at },
    draft_version_id: draft?.id ?? null,
    withdraw_notice_at: t.withdraw_notice_at,
    withdraw_effective_at: t.withdraw_effective_at,
    created_at: t.created_at,
    updated_at: t.updated_at,
  };
}

export interface TemplateVariableView {
  id: string;
  key: string;
  label: string;
  group_label: string;
  data_type: string;
  products: string[];
  ats_binding_key: string | null;
  sample_value: string | null;
  active: boolean;
  created_at: Date;
  updated_at: Date;
}

function toVariableView(r: TemplateVariableRow): TemplateVariableView {
  return {
    id: r.id,
    key: r.key,
    label: r.label,
    group_label: r.group_label,
    data_type: r.data_type,
    products: [...r.products],
    ats_binding_key: r.ats_binding_key,
    sample_value: r.sample_value,
    active: r.active,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

// TEMPLATE-IMPORT-1 §3.1 — a file refusal is 422 VALIDATION_ERROR with a stable details.reason.
function importRefusal(e: WordImportRefusedError, requestId: string): AramoError {
  return new AramoError('VALIDATION_ERROR', `Word import refused: ${e.reason}`, 422, { requestId, details: { reason: e.reason, ...e.details } });
}

function bad(message: string, requestId: string, reason?: string): AramoError {
  return new AramoError('VALIDATION_ERROR', message, 400, { requestId, ...(reason !== undefined ? { details: { reason } } : {}) });
}

function requiredText(v: unknown, field: string, max: number, requestId: string): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (s.length === 0) throw bad(`${field} is required`, requestId);
  if (s.length > max) throw bad(`${field} must be at most ${max} characters`, requestId);
  return s;
}

function optionalText(v: unknown, field: string, max: number, requestId: string): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') throw bad(`${field} must be a string or null`, requestId);
  const s = v.trim();
  if (s.length > max) throw bad(`${field} must be at most ${max} characters`, requestId);
  return s.length === 0 ? null : s;
}

// TEMPLATE-PRODUCT-1 §2.3 — product tags are a fixed choice: the entitlement capability
// keys in TEMPLATE_PRODUCT_KEYS (ats, sign). Anything else — another string, the old
// upper-case tags, a non-array — is 422. Duplicates collapse; order is kept.
function productTags(v: unknown, requestId: string): TemplateProductKey[] {
  const invalid = (message: string): AramoError =>
    new AramoError('VALIDATION_ERROR', message, 422, { requestId, details: { reason: 'invalid_product', allowed: [...TEMPLATE_PRODUCT_KEYS] } });
  if (!Array.isArray(v)) throw invalid('products must be an array of product keys');
  const out: TemplateProductKey[] = [];
  for (const p of v) {
    if (!isTemplateProductKey(p)) throw invalid(`invalid product: ${String(p)} (allowed: ${TEMPLATE_PRODUCT_KEYS.join(', ')})`);
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

// TEMPLATE-PRODUCT-1 §2.7 — a template's tags must be a subset of its document type's
// products (422 VALIDATION_ERROR details.reason=products_not_in_type).
function assertProductsInType(products: readonly string[], typeProducts: readonly string[], requestId: string): void {
  const outside = products.filter((p) => !typeProducts.includes(p));
  if (outside.length > 0) {
    throw new AramoError('VALIDATION_ERROR', `products ${outside.join(', ')} are not products of this document type`, 422, {
      requestId,
      details: { reason: 'products_not_in_type', products: outside, type_products: [...typeProducts] },
    });
  }
}

@Controller('platform')
@UseGuards(JwtAuthGuard, RolesGuard)
export class PlatformDocumentTemplatesController {
  constructor(
    private readonly templates: TemplatesRepository,
    private readonly variables: TemplateVariablesRepository,
    // The same capability port the tenant admin flow uses (provided @Global by
    // TemplateCapabilitiesModule). @Optional only so the class can be unit-built.
    @Optional() @Inject(TEMPLATE_CAPABILITIES) private readonly caps?: TemplateCapabilitiesPort,
    // T-6 — the template audit seam (@Global, bound in apps/ats-service). @Optional only so the
    // class can be unit-built; withdrawal REFUSES when it is absent (audit is a MUST).
    @Optional() @Inject(TEMPLATE_AUDIT) private readonly audit?: TemplateAuditPort,
  ) {}

  // ---- Aramo default templates -------------------------------------------

  // SYSTEM document types an Aramo default may target (the create form's type list).
  // Declared before ':id' so the literal segment is matched first.
  // TEMPLATE-PRODUCT-1 §4.4 — only active TEMPLATE types with a kind set (an UPLOAD slot such
  // as TALENT_* or an unconfigured type is never offered), with the products a template of
  // the type may be tagged with (§2.7) and its kind / category.
  @Get('document-templates/document-types')
  @RequireScopes('platform:document_template:read')
  async listDocumentTypes(@AuthContext() auth: AuthContextType, @RequestId() requestId: string) {
    this.assertPlatform(auth, requestId);
    const types = await this.templates.listTemplateDocumentTypes();
    // TEMPLATE-PRODUCT-1 §5.1 — configurability from data (every configured EDITABLE type).
    const configurable = new Set<string>();
    for (const t of types) if ((await this.caps?.isConfigurable(t.id)) === true) configurable.add(t.id);
    return {
      document_types: types.map((t) => ({
        id: t.id,
        key: t.key,
        name: t.name,
        configurable: configurable.has(t.id),
        template_kind: t.template_kind,
        products: [...t.products],
        category: t.category,
      })),
    };
  }

  @Get('document-templates')
  @RequireScopes('platform:document_template:read')
  async list(@AuthContext() auth: AuthContextType, @RequestId() requestId: string): Promise<{ templates: PlatformTemplateView[] }> {
    this.assertPlatform(auth, requestId);
    const rows = await this.templates.listPlatformTemplates();
    return { templates: rows.map((t) => toTemplateView(t, t.versions)) };
  }

  @Post('document-templates')
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('platform:document_template:manage')
  async create(
    @Body() body: Record<string, unknown> | undefined,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ): Promise<PlatformTemplateView> {
    this.assertPlatform(auth, requestId);
    const document_type_id = typeof body?.['document_type_id'] === 'string' ? body['document_type_id'] : '';
    const name = requiredText(body?.['name'], 'name', NAME_MAX, requestId);
    const description = optionalText(body?.['description'], 'description', DESCRIPTION_MAX, requestId);
    const template_kind = typeof body?.['template_kind'] === 'string' ? body['template_kind'] : '';
    if (!TEMPLATE_KINDS.has(template_kind)) throw bad('invalid template_kind', requestId);
    const products = body?.['products'] === undefined ? [] : productTags(body['products'], requestId);
    const type = (await this.templates.listTemplateDocumentTypes()).find((t) => t.id === document_type_id);
    if (type === undefined) {
      throw bad('document_type_id must be an active SYSTEM template document type with a kind set', requestId, 'document_type_not_system');
    }
    assertProductsInType(products, type.products, requestId);
    return this.run(requestId, async () => {
      const t = await this.templates.createPlatformTemplate({
        document_type_id,
        name,
        ...(description !== null ? { description } : {}),
        template_kind,
        products,
        created_by: auth.sub,
      });
      return toTemplateView(t, []);
    });
  }

  @Get('document-templates/:id')
  @RequireScopes('platform:document_template:read')
  async get(
    @Param('id', ParseUUIDPipe) id: string,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ) {
    this.assertPlatform(auth, requestId);
    return this.run(requestId, async () => {
      const t = await this.templates.getPlatformTemplate(id);
      const versions = await this.templates.listPlatformVersions(id);
      return { ...toTemplateView(t, versions), versions: versions.map((v) => this.versionView(v)) };
    });
  }

  // Name / description / product tags (D9). Status, versions and withdrawal are not
  // writable here.
  @Patch('document-templates/:id')
  @RequireScopes('platform:document_template:manage')
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: Record<string, unknown> | undefined,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ): Promise<PlatformTemplateView> {
    this.assertPlatform(auth, requestId);
    const patch: { name?: string; description?: string | null; products?: string[] } = {};
    if (body !== undefined && body !== null && 'name' in body) patch.name = requiredText(body['name'], 'name', NAME_MAX, requestId);
    if (body !== undefined && body !== null && 'description' in body) {
      patch.description = optionalText(body['description'], 'description', DESCRIPTION_MAX, requestId);
    }
    if (body !== undefined && body !== null && 'products' in body) patch.products = productTags(body['products'], requestId);
    if (Object.keys(patch).length === 0) throw bad('one of name, description, products is required', requestId);
    return this.run(requestId, async () => {
      if (patch.products !== undefined) {
        const current = await this.templates.getPlatformTemplate(id);
        const type = await this.templates.findSystemDocumentType(current.document_type_id);
        assertProductsInType(patch.products, type?.products ?? [], requestId);
      }
      const t = await this.templates.updatePlatformTemplate(id, patch);
      return toTemplateView(t, await this.templates.listPlatformVersions(id));
    });
  }

  // T-6 (§9) — publish a withdrawal: withdraw_notice_at = now, withdraw_effective_at =
  // now + notice_days. Only a published (ACTIVE) default with no withdrawal pending.
  // Affected tenants see it at GET /v1/document-templates/notices until the effective
  // date (+ grace); from the effective date the resolver falls back (D10).
  @Post('document-templates/:id/withdraw')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('platform:document_template:manage')
  async withdraw(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: Record<string, unknown> | undefined,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ): Promise<PlatformTemplateView> {
    this.assertPlatform(auth, requestId);
    const rawDays = body?.['notice_days'];
    let notice_days = DEFAULT_NOTICE_DAYS;
    if (rawDays !== undefined && rawDays !== null) {
      if (typeof rawDays !== 'number' || !Number.isInteger(rawDays) || rawDays < 0 || rawDays > MAX_NOTICE_DAYS) {
        throw bad(`notice_days must be an integer between 0 and ${MAX_NOTICE_DAYS}`, requestId, 'invalid_notice_days');
      }
      notice_days = rawDays;
    }
    const reason = optionalText(body?.['reason'], 'reason', WITHDRAW_REASON_MAX, requestId);
    const audit = this.requireAudit(requestId);
    return this.run(requestId, async () => {
      const t = await this.templates.withdrawPlatformTemplate({
        id,
        notice_days,
        beforeWrite: (p) =>
          audit.recordPlatformWithdrawal({
            action: 'published',
            actor_id: auth.sub,
            template_id: p.template.id,
            document_type_id: p.template.document_type_id,
            withdraw_notice_at: p.withdraw_notice_at.toISOString(),
            withdraw_effective_at: p.withdraw_effective_at.toISOString(),
            notice_days,
            reason,
            requestId,
          }),
      });
      return toTemplateView(t, await this.templates.listPlatformVersions(id));
    });
  }

  // T-6 (§9) — cancel a PENDING withdrawal (before its effective date). Refused once it
  // has taken effect, when none is pending, or while a replacement default of the same
  // type is live (one live default per type) — 409 TEMPLATE_PLATFORM_DEFAULT_CONFLICT.
  @Post('document-templates/:id/withdraw/cancel')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('platform:document_template:manage')
  async cancelWithdrawal(
    @Param('id', ParseUUIDPipe) id: string,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ): Promise<PlatformTemplateView> {
    this.assertPlatform(auth, requestId);
    const audit = this.requireAudit(requestId);
    return this.run(requestId, async () => {
      const t = await this.templates.cancelPlatformWithdrawal({
        id,
        beforeWrite: (c) =>
          audit.recordPlatformWithdrawal({
            action: 'cancelled',
            actor_id: auth.sub,
            template_id: c.template.id,
            document_type_id: c.template.document_type_id,
            withdraw_notice_at: c.withdraw_notice_at?.toISOString() ?? null,
            withdraw_effective_at: c.withdraw_effective_at.toISOString(),
            requestId,
          }),
      });
      return toTemplateView(t, await this.templates.listPlatformVersions(id));
    });
  }

  // TEMPLATE-PRODUCT-1 §3.2 — delete a never-published Aramo default (204). Allowed only
  // while it is DRAFT with no published version and nothing references it (selection,
  // documents, adopted copies); otherwise 409 TEMPLATE_IN_USE with details.reasons.
  @Delete('document-templates/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequireScopes('platform:document_template:manage')
  async deleteTemplate(
    @Param('id', ParseUUIDPipe) id: string,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ): Promise<void> {
    this.assertPlatform(auth, requestId);
    const audit = this.requireAudit(requestId, 'template delete');
    await this.run(requestId, () =>
      this.templates.deletePlatformTemplate({
        id,
        beforeDelete: ({ template }) =>
          audit.recordPlatformDeletion({
            action: 'template_deleted',
            actor_id: auth.sub,
            template_id: template.id,
            document_type_id: template.document_type_id,
            name: template.name,
            version_id: null,
            version_number: null,
            requestId,
          }),
      }),
    );
  }

  // The governed Insert-field catalog for this default's document type (catalog-driven).
  @Get('document-templates/:id/allowed-bindings')
  @RequireScopes('platform:document_template:read')
  async allowedBindings(
    @Param('id', ParseUUIDPipe) id: string,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ) {
    this.assertPlatform(auth, requestId);
    return this.run(requestId, async () => {
      const t = await this.templates.getPlatformTemplate(id);
      // PLATFORM content carries no tenant asset (§3.5 [TD]) — tenant branding is bound at
      // render (T-3), so the editor never offers a logo here.
      return { bindings: (await this.caps?.listAllowedBindings(t.document_type_id)) ?? [], tenant_logo: { available: false, tenant_name: null } };
    });
  }

  // Open a DRAFT (one per template). With no body content the draft starts from the
  // current ACTIVE version's content (the capability's draftContentFrom transform, as in
  // the tenant flow); with { render_schema_version, field_schema } it starts from that
  // content, normalised by the capability (html allowlist sanitisation, catalog keys).
  @Post('document-templates/:id/versions')
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('platform:document_template:manage')
  async createDraft(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: Record<string, unknown> | undefined,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ) {
    this.assertPlatform(auth, requestId);
    const internal_notes = optionalText(body?.['internal_notes'], 'internal_notes', INTERNAL_NOTES_MAX, requestId);
    const hasContent = body !== undefined && body !== null && 'field_schema' in body;
    let render_schema_version: string | undefined;
    if (hasContent) {
      const rsv = body['render_schema_version'];
      if (typeof rsv !== 'string' || rsv.length === 0) throw bad('render_schema_version is required with field_schema', requestId);
      render_schema_version = rsv;
    }
    return this.run(requestId, async () => {
      const t = await this.templates.getPlatformTemplate(id);
      const caps = this.caps;
      const configurable = caps !== undefined && (await caps.isConfigurable(t.document_type_id));
      if (hasContent && render_schema_version !== undefined) {
        const field_schema = configurable
          ? await caps.normalizeDraftContent({
              document_type_id: t.document_type_id,
              render_schema_version,
              field_schema: body['field_schema'],
              existing_field_schema: null,
              requestId,
            })
          : body['field_schema'];
        const v = await this.templates.createPlatformVersion({
          template_id: id,
          render_schema_version,
          field_schema,
          internal_notes,
          created_by: auth.sub,
        });
        return this.versionView(v);
      }
      const transform = configurable
        ? (c: { render_schema_version: string; field_schema: unknown }) => caps.draftContentFrom({ document_type_id: t.document_type_id, ...c })
        : undefined;
      const v = await this.templates.createPlatformDraftFromActive({
        template_id: id,
        created_by: auth.sub,
        ...(transform !== undefined ? { transform } : {}),
      });
      return this.versionView(v);
    });
  }

  // TEMPLATE-IMPORT-1 (Directive v1.1 LOCKED) W-1 … W-8 — import a Word (.docx) file as the
  // DRAFT of an EDITABLE Aramo default. Body JSON { filename, content_base64 } (main.ts mounts
  // a 15 MB parser for this route only). The file is checked and converted in-process
  // (word-import/), then saved through the SAME normaliser + createPlatformVersion path as a
  // hand-built draft (sanitiser, known `{{key}}` → chip, 256 KiB cap). One DRAFT per template:
  // an open draft refuses the import (draft_exists; the console offers Discard and import).
  // The import is audited (file facts and counts, never the text).
  @Post('document-templates/:id/versions/import')
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('platform:document_template:manage')
  async importWord(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: Record<string, unknown> | undefined,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ) {
    this.assertPlatform(auth, requestId);
    const filename = requiredText(body?.['filename'], 'filename', WORD_IMPORT_FILENAME_MAX, requestId);
    const raw = body?.['content_base64'];
    if (typeof raw !== 'string' || raw.length === 0) throw bad('content_base64 (the .docx file, base64) is required', requestId, 'content_required');
    // Refuse an oversized upload before decoding it (base64 is 4/3 of the bytes).
    if (Math.floor((raw.length * 3) / 4) > WORD_IMPORT_MAX_FILE_BYTES + 3) {
      throw importRefusal(new WordImportRefusedError('import_too_large', { max_bytes: WORD_IMPORT_MAX_FILE_BYTES }), requestId);
    }
    const bytes = new Uint8Array(Buffer.from(raw, 'base64'));
    const audit = this.requireAudit(requestId, 'Word import');
    return this.run(requestId, async () => {
      const t = await this.templates.getPlatformTemplate(id);
      const caps = this.caps;
      if (caps === undefined || t.template_kind === 'UPLOADED_PDF' || !(await caps.isConfigurable(t.document_type_id))) {
        throw importRefusal(new WordImportRefusedError('import_not_editable'), requestId);
      }
      const open = (await this.templates.listPlatformVersions(id)).find((v) => v.status === 'DRAFT');
      if (open !== undefined) {
        throw new AramoError('TEMPLATE_DRAFT_ALREADY_EXISTS', 'This template already has a draft; discard it to import', 409, {
          requestId,
          details: { reason: 'draft_exists', draft_version_id: open.id },
        });
      }
      let converted: Awaited<ReturnType<typeof convertDocx>>;
      try {
        converted = await convertDocx(filename, bytes);
      } catch (e) {
        if (e instanceof WordImportRefusedError) throw importRefusal(e, requestId);
        throw e;
      }
      // W-5 — the 256 KiB cap, with the measured size (the normaliser re-checks after sanitising).
      const mappedBytes = Buffer.byteLength(converted.html, 'utf8');
      if (mappedBytes > CONTENT_MAX_BYTES_V2) {
        throw new AramoError('VALIDATION_ERROR', 'The imported document is larger than a template can hold', 422, {
          requestId,
          details: { reason: 'content_too_large', bytes: mappedBytes, max_bytes: CONTENT_MAX_BYTES_V2 },
        });
      }
      const render_schema_version = CURRENT_HTML_CONTENT_VERSION;
      const field_schema = (await caps.normalizeDraftContent({
        document_type_id: t.document_type_id,
        render_schema_version,
        field_schema: { render_schema_version, title: converted.title, html: converted.html },
        existing_field_schema: null,
        requestId,
      })) as { html?: unknown };
      const html = typeof field_schema.html === 'string' ? field_schema.html : '';
      const v = await this.templates.createPlatformVersion({ template_id: id, render_schema_version, field_schema, internal_notes: null, created_by: auth.sub });
      // W-4 — `{{key}}` left as text after the normaliser chipped the known keys (chips are tags,
      // so only the text is scanned), with how often each occurs.
      const left = new Map<string, number>();
      for (const k of placeholderKeysIn(html.replace(/<[^>]*>/g, ' '))) left.set(k, (left.get(k) ?? 0) + 1);
      const unknown_placeholders = [...left.entries()].map(([key, count]) => ({ key, count }));
      const counts = blockCounts(html);
      const content_bytes = Buffer.byteLength(html, 'utf8');
      await audit.recordPlatformImport({
        actor_id: auth.sub,
        template_id: id,
        version_id: v.id,
        document_type_id: t.document_type_id,
        source_filename: filename,
        source_sha256: createHash('sha256').update(bytes).digest('hex'),
        source_bytes: bytes.byteLength,
        content_bytes,
        counts: {
          ...counts,
          ...Object.fromEntries(converted.warnings.map((w) => [`warning:${w.code}`, w.count])),
          unknown_placeholders: unknown_placeholders.length,
        },
        requestId,
      });
      return {
        version: this.versionView(v),
        summary: { title: converted.title, counts, warnings: converted.warnings, unknown_placeholders, content_bytes },
      };
    });
  }

  @Get('document-templates/versions/:versionId')
  @RequireScopes('platform:document_template:read')
  async getVersion(
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ) {
    this.assertPlatform(auth, requestId);
    return this.run(requestId, async () => this.versionView(await this.templates.getPlatformVersion(versionId)));
  }

  // DRAFT content / notes update. DRAFT-only (ACTIVE/RETIRED → 409 TEMPLATE_IMMUTABLE);
  // a content edit re-arms the §18 preview gate (repo: previewed_fingerprint := null).
  @Patch('document-templates/versions/:versionId')
  @RequireScopes('platform:document_template:manage')
  async updateDraft(
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @Body() body: Record<string, unknown> | undefined,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ) {
    this.assertPlatform(auth, requestId);
    const hasContent = body !== undefined && body !== null && 'field_schema' in body;
    const hasNotes = body !== undefined && body !== null && 'internal_notes' in body;
    if (!hasContent && !hasNotes) throw bad('field_schema or internal_notes is required', requestId);
    const internal_notes = hasNotes ? optionalText(body['internal_notes'], 'internal_notes', INTERNAL_NOTES_MAX, requestId) : undefined;
    const rsvRaw = body?.['render_schema_version'];
    if (rsvRaw !== undefined && (typeof rsvRaw !== 'string' || rsvRaw.length === 0)) throw bad('invalid render_schema_version', requestId);
    const render_schema_version = rsvRaw as string | undefined;
    // TEMPLATE-FIELDS-1 F-14 — `fields`: the inline field rows saved WITH the content (one
    // transaction). Absent ⇒ the draft's rows are kept (and the content must still match them).
    const hasFields = body !== undefined && body !== null && 'fields' in body;
    let fields: InlineFieldRowInput[] | undefined;
    if (hasFields) {
      if (!hasContent) throw bad('fields are saved with the content (field_schema)', requestId, 'fields_require_content');
      const parsed = parseInlineFieldRows(body['fields'], { sender_filled_enabled: senderFilledFieldsEnabled(process.env) });
      if (!parsed.ok) {
        throw new AramoError('VALIDATION_ERROR', parsed.message, 422, {
          requestId,
          details: { reason: parsed.reason, ...(parsed.index !== undefined ? { index: parsed.index } : {}), ...(parsed.field !== undefined ? { field: parsed.field } : {}) },
        });
      }
      fields = parsed.rows;
    }
    return this.run(requestId, async () => {
      let field_schema: unknown = hasContent ? body['field_schema'] : undefined;
      if (hasContent && this.caps !== undefined) {
        const existing = await this.templates.getPlatformVersion(versionId);
        if (existing.status !== 'DRAFT') {
          throw new AramoError('TEMPLATE_IMMUTABLE', `TemplateVersion ${versionId} is not a DRAFT`, 409, { requestId });
        }
        const t = await this.templates.getPlatformTemplate(existing.template_id);
        if (await this.caps.isConfigurable(t.document_type_id)) {
          const rows = fields ?? (await this.templates.listPlatformFields(versionId)).map(inlineRowOf);
          field_schema = await this.caps.normalizeDraftContent({
            document_type_id: t.document_type_id,
            render_schema_version: render_schema_version ?? existing.render_schema_version,
            field_schema: body['field_schema'],
            existing_field_schema: existing.field_schema,
            requestId,
            fields: rows,
            owner: 'PLATFORM',
          });
        }
      }
      if (fields !== undefined) {
        const saved = await this.templates.updatePlatformDraftContentWithFields({
          version_id: versionId,
          field_schema,
          ...(render_schema_version !== undefined ? { render_schema_version } : {}),
          fields,
        });
        if (internal_notes !== undefined) return this.versionView(await this.templates.updatePlatformDraftVersion({ version_id: versionId, internal_notes }));
        return this.versionView(saved);
      }
      const v = await this.templates.updatePlatformDraftVersion({
        version_id: versionId,
        ...(hasContent ? { field_schema } : {}),
        ...(render_schema_version !== undefined ? { render_schema_version } : {}),
        ...(internal_notes !== undefined ? { internal_notes } : {}),
      });
      return this.versionView(v);
    });
  }

  // TEMPLATE-PRODUCT-1 §3.1 — discard the open DRAFT of an Aramo default (204). Mirrors
  // the tenant DELETE /v1/document-templates/versions/:versionId: DRAFT only (ACTIVE /
  // RETIRED → 409 TEMPLATE_IMMUTABLE); the published version is untouched.
  @Delete('document-templates/versions/:versionId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequireScopes('platform:document_template:manage')
  async discardDraft(
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ): Promise<void> {
    this.assertPlatform(auth, requestId);
    const audit = this.requireAudit(requestId, 'draft discard');
    await this.run(requestId, () =>
      this.templates.deletePlatformDraftVersion({
        version_id: versionId,
        beforeDelete: ({ version, template }) =>
          audit.recordPlatformDeletion({
            action: 'draft_discarded',
            actor_id: auth.sub,
            template_id: template.id,
            document_type_id: template.document_type_id,
            name: template.name,
            version_id: version.id,
            version_number: version.version_number,
            requestId,
          }),
      }),
    );
  }

  // Fixed-sample preview of the CURRENT draft content (samples from the variable
  // catalog). Recording it arms the §18 publish gate for exactly this content.
  @Post('document-templates/versions/:versionId/preview')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('platform:document_template:manage')
  async preview(
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ) {
    this.assertPlatform(auth, requestId);
    return this.run(requestId, async () => {
      const v = await this.templates.getPlatformVersion(versionId);
      const t = await this.templates.getPlatformTemplate(v.template_id);
      if (this.caps === undefined || !(await this.caps.isConfigurable(t.document_type_id))) {
        throw bad('this document type is not configurable', requestId);
      }
      const out = await this.caps.renderSamplePreview({
        document_type_id: t.document_type_id,
        field_schema: v.field_schema,
        render_schema_version: v.render_schema_version,
        requestId,
        fields: (await this.templates.listPlatformFields(versionId)).map(inlineRowOf),
      });
      await this.templates.recordPlatformPreview(versionId);
      return out;
    });
  }

  // Publish = DRAFT → ACTIVE: closed-binding validation (catalog), then the §18 preview
  // gate (409 TEMPLATE_PREVIEW_REQUIRED unless the current content was previewed), then
  // the prior ACTIVE version is RETIRED and current_version_id moves (tenants only ever
  // resolve the current version — D3). Documents already generated keep their pin.
  // TEMPLATE-SYNC-1 S-13 (R-10) — a publish that moves a DRAFT to ACTIVE writes the GLOBAL
  // audit event identity.document_template.platform_published (template, version, number)
  // AFTER it succeeds, through the non-swallowing writer (no audit port ⇒ refused). A repeated
  // publish of an already ACTIVE version is a no-op and writes nothing. Companies that adopted
  // the default are told through the server-computed `master` flag; their copies never change.
  @Post('document-templates/versions/:versionId/publish')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('platform:document_template:manage')
  async publish(
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ) {
    this.assertPlatform(auth, requestId);
    const audit = this.requireAudit(requestId, 'publish');
    return this.run(requestId, async () => {
      const v = await this.templates.getPlatformVersion(versionId);
      const t = await this.templates.getPlatformTemplate(v.template_id);
      if (this.caps !== undefined) {
        await this.caps.validateDraftContent({
          document_type_id: t.document_type_id,
          field_schema: v.field_schema,
          render_schema_version: v.render_schema_version,
          requestId,
          // TEMPLATE-FIELDS-1 F-3 / F-6 / F-9 re-checked at publish; F-17 the `ats` refusal.
          fields: (await this.templates.listPlatformFields(versionId)).map(inlineRowOf),
          products: t.products ?? [],
        });
      }
      const published = await this.templates.activatePlatformVersion({ version_id: versionId, actor_id: auth.sub });
      if (v.status === 'DRAFT') {
        await audit.recordPlatformPublished({
          actor_id: auth.sub,
          template_id: t.id,
          document_type_id: t.document_type_id,
          version_id: published.id,
          version_number: published.version_number,
          requestId,
        });
      }
      return this.versionView(published);
    });
  }

  // ---- Template variable catalog (ADR-0034 D7) ---------------------------

  @Get('template-variables')
  @RequireScopes('platform:document_template:read')
  async listVariables(@AuthContext() auth: AuthContextType, @RequestId() requestId: string): Promise<{ variables: TemplateVariableView[] }> {
    this.assertPlatform(auth, requestId);
    return { variables: (await this.variables.listAll()).map(toVariableView) };
  }

  @Post('template-variables')
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('platform:document_template:manage')
  async createVariable(
    @Body() body: Record<string, unknown> | undefined,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ): Promise<TemplateVariableView> {
    this.assertPlatform(auth, requestId);
    const key = typeof body?.['key'] === 'string' ? body['key'].trim() : '';
    if (key.length > VARIABLE_KEY_MAX || !VARIABLE_KEY.test(key)) {
      throw bad('key must be dotted lower_snake segments (e.g. talent.full_name)', requestId, 'invalid_key');
    }
    const fields = this.variableFields(body ?? {}, requestId, true);
    const { label, group_label, data_type } = fields;
    // create=true makes variableFields require (or throw on) all three.
    if (label === undefined || group_label === undefined || data_type === undefined) {
      throw bad('label, group_label and data_type are required', requestId);
    }
    return this.runVariables(requestId, async () =>
      toVariableView(
        await this.variables.create({
          key,
          label,
          group_label,
          data_type,
          products: fields.products ?? [],
          ats_binding_key: fields.ats_binding_key ?? null,
          sample_value: fields.sample_value ?? null,
          active: fields.active ?? true,
        }),
      ),
    );
  }

  // label / group / data_type / products / ats_binding_key / sample_value / active.
  // The key is immutable (it is the token stored inside template content).
  @Patch('template-variables/:id')
  @RequireScopes('platform:document_template:manage')
  async updateVariable(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: Record<string, unknown> | undefined,
    @AuthContext() auth: AuthContextType,
    @RequestId() requestId: string,
  ): Promise<TemplateVariableView> {
    this.assertPlatform(auth, requestId);
    if (body !== undefined && body !== null && 'key' in body) throw bad('key is immutable', requestId, 'key_immutable');
    const patch = this.variableFields(body ?? {}, requestId, false);
    if (Object.keys(patch).length === 0) throw bad('no updatable field supplied', requestId);
    return this.runVariables(requestId, async () => toVariableView(await this.variables.update(id, patch)));
  }

  // ---- Internal ----------------------------------------------------------

  private variableFields(body: Record<string, unknown>, requestId: string, create: boolean): UpdateTemplateVariableInput {
    const out: { -readonly [K in keyof UpdateTemplateVariableInput]: UpdateTemplateVariableInput[K] } = {};
    if (create || 'label' in body) out.label = requiredText(body['label'], 'label', LABEL_MAX, requestId);
    if (create || 'group_label' in body) out.group_label = requiredText(body['group_label'], 'group_label', LABEL_MAX, requestId);
    if (create || 'data_type' in body) {
      const dt = body['data_type'];
      if (typeof dt !== 'string' || !(TEMPLATE_VARIABLE_DATA_TYPES as readonly string[]).includes(dt)) {
        throw bad(`data_type must be one of ${TEMPLATE_VARIABLE_DATA_TYPES.join(', ')}`, requestId);
      }
      out.data_type = dt as TemplateVariableDataType;
    }
    if ('products' in body) out.products = productTags(body['products'], requestId);
    if ('ats_binding_key' in body) {
      const v = optionalText(body['ats_binding_key'], 'ats_binding_key', VARIABLE_KEY_MAX, requestId);
      if (v !== null && !VARIABLE_KEY.test(v)) throw bad('invalid ats_binding_key', requestId, 'invalid_key');
      out.ats_binding_key = v;
    }
    if ('sample_value' in body) out.sample_value = optionalText(body['sample_value'], 'sample_value', SAMPLE_MAX, requestId);
    if ('active' in body) {
      if (typeof body['active'] !== 'boolean') throw bad('active must be a boolean', requestId);
      out.active = body['active'];
    }
    return out;
  }

  // A PLATFORM version view (same shape as the tenant version view; a PLATFORM default
  // never carries a logo asset).
  private versionView<V extends object>(v: V): V & { logo: null } {
    return { ...v, logo: null };
  }

  private requireAudit(requestId: string, what = 'withdrawal'): TemplateAuditPort {
    if (this.audit === undefined) {
      throw new AramoError('INTERNAL_ERROR', `Template audit is not configured; ${what} refused`, 500, { requestId });
    }
    return this.audit;
  }

  private assertPlatform(auth: AuthContextType, requestId: string): void {
    // DDR §13.1 tripwire app-side — a tenant token cannot satisfy a platform route.
    if (auth.consumer_type !== 'platform') {
      throw new AramoError('INSUFFICIENT_PERMISSIONS', 'Platform routes require consumer_type=platform', 403, {
        requestId,
        details: { reason: 'tier_mismatch', consumer_type: auth.consumer_type },
      });
    }
  }

  private async run<T>(requestId: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      throw templateErrorToHttp(e, requestId);
    }
  }

  private async runVariables<T>(requestId: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof TemplateVariableNotFoundError) throw new AramoError('NOT_FOUND', e.message, 404, { requestId });
      if (e instanceof TemplateVariableKeyConflictError) {
        throw new AramoError('VALIDATION_ERROR', e.message, 409, { requestId, details: { reason: 'key_exists', key: e.key } });
      }
      throw e;
    }
  }
}

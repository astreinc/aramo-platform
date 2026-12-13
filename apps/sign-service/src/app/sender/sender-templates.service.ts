import { randomUUID } from 'node:crypto';

import { Inject, Injectable, Optional } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import type { AuthContextType } from '@aramo/auth';
import { EsignSenderRepository, SignUserProfileRepository, type TemplateFieldInput, type TemplateRecipientInput } from '@aramo/sign';
import { type SignTemplateFieldDefinition, type SignTemplatePreviewResponse, type SignTemplateRenderResponse, type SignTemplateSigning } from '@aramo/documents-contracts';
import { SignTemplateEntitlementService } from '@aramo/subscription';
import { EMAIL_PATTERN, ENVELOPE_SUBJECT_MAX, templateSection } from '@aramo/sign-client';
import {
  RETIRED_FIELD_TYPES,
  TEMPLATE_TYPE_MAPPING,
  checkboxGroupIssues,
  fieldConditionIssues,
  fieldTypesFor,
  parseTemplateFieldSettings,
  senderFilledFieldsEnabled,
  setFieldSettings,
  templateNameModeOf,
  type TemplateFieldSettings,
} from '@aramo/sign-fields';

import { DOCUMENT_TEMPLATES_PORT, type DocumentTemplatesPort } from '../document-templates-http.adapter.js';
import { SIGN_TEMPLATES_FEATURE, SignFeatureGate } from '../sign-feature.gate.js';

import { DOCUMENT_TEMPLATE_READ_SCOPE, ESIGN_CREATE_SCOPE, SenderContextService } from './sender-context.service.js';
import { sanitizeMessage } from './envelope-contracts.js';
import { MAX_SIGNERS, ROUTING_MODES, SenderEnvelopeService, selfSignSingleRecipient } from './sender-envelope.service.js';

// DOC-TEMPLATE-LIB-1 T-5 — Implementation Directive v1.0 (LOCKED) §7.2–7.4 (ADR-0034 D6,
// D7, D12; Conforming Amendment #7). "Start an envelope from a template" in the Aramo Sign
// console. Templates are Documents-owned: Sign holds NO template data and never touches the
// documents schema — it lists, previews and renders through the Documents API over the
// signed service-to-service channel (DocumentTemplatesHttpAdapter).
//
// Authorization happens HERE, before any call: the S2S request carries no user scope, so
// sign-service checks the caller's session holds document_template:read (the Sign "use"
// permission — sign:template:use/manage are removed) and, for an envelope,
// sign:envelope:create. Every route is also gated by the plan capability `sign.templates`
// (launch availability; flipping it is a PO commercial decision).
//
// The envelope is an ordinary Sign console draft (source_application 'aramo-sign') whose
// document is a CORE_REF source: the frozen DocumentRevision apps/ats-service rendered, pinned to
// the exact template version.
//
// Aramo Sign Feature-Parity 1.1 (Feature-Parity Program Directive v1.0 LOCKED §1.1, §5 D-1; PO
// locked model 2026-11-01) — templates are authored ONLY at the platform level and adopted,
// edited and approved by the tenant in the shared Template Studio (Org Home); Aramo Sign never
// creates, edits or stores a template. Sign lists what the tenant adopted and approved,
// previews it and starts an envelope from it. Every route now also checks the PLAN after the
// launch gate: the Free plan never gets templates (Catalog v2 P-6), nor a subscription that
// does not send. The launch gate itself (sign.templates NOT_AVAILABLE) is unchanged.


// Public API Phase 1 (R-3) — the calling application's provenance for an API-created draft.
export interface DraftProvenance {
  source_application: string;
  installation_id: string;
  origin_actor_kind: 'USER' | 'APPLICATION';
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = EMAIL_PATTERN;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;
const MAX_TITLE = ENVELOPE_SUBJECT_MAX;
// M-A5 §1.4 — at most 10 copy recipients.
const MAX_COPY_RECIPIENTS = 10;
// The engine field types a template placement may carry (the internal path is not
// limited by the public authoring whitelist; ACKNOWLEDGEMENT is never placed by a template).
// FIELD-PARITY-1 P1-2 — the catalog's `template_editable` surface (P1-6: never PAYMENT); a
// fixed form is held to its own `template_fixed_form` surface (today the same 6 types).
// FIELD-PARITY-1 P1-4 — a signer field of any other type is REFUSED (409
// template_field_type_unsupported, assertTemplateFieldsCarried), never silently dropped.
// FIELD-PARITY-1 P3 (R-1, R-9) — every type the template surfaces carry (the profile types,
// ACKNOWLEDGEMENT and the new types too); CURRENCY and SIGNER_EMAIL are carried as NUMBER (money)
// and EMAIL (TEMPLATE_TYPE_MAPPING); IMAGE is retired (refused, template_field_type_retired).
const TEMPLATE_FIELD_TYPES: ReadonlySet<string> = new Set(fieldTypesFor('template_editable'));
const FIXED_FORM_FIELD_TYPES: ReadonlySet<string> = new Set(fieldTypesFor('template_fixed_form'));
const RETIRED_TYPES: ReadonlySet<string> = new Set(RETIRED_FIELD_TYPES);

function bad(requestId: string, message: string, details?: Record<string, unknown>): AramoError {
  return new AramoError('VALIDATION_ERROR', message, 400, { requestId, ...(details !== undefined ? { details } : {}) });
}

function textValues(raw: unknown, requestId: string): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw bad(requestId, 'values must be an object of text values', { field: 'values' });
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== 'string') throw bad(requestId, `value for ${k} must be text`, { field: 'values', key: k });
    out[k] = v;
  }
  return out;
}

export interface FromTemplateBody {
  template_id?: unknown;
  values?: unknown;
  subject?: unknown;
  idempotency_key?: unknown;
  // Optional first signer: the template's signature area is placed for them.
  signer?: unknown;
  // Amendment M-A6 §3.5 — multi-role binding (mutually exclusive with `signer`): one
  // recipient per SIGNER role, optional copy recipients for CC roles, the routing mode
  // and the sender message (defaults: the template's).
  recipients?: unknown;
  cc?: unknown;
  routing_mode?: unknown;
  message?: unknown;
  // Aramo Sign Mobile M-A12 W1-A — "self": the caller signs alone (Templates as a source for
  // "Sign a document"). No signer / recipients / cc may be given.
  mode?: unknown;
}

interface RoleBinding {
  role_key: string;
  name: string;
  email: string;
}

function roleBindings(raw: unknown, field: 'recipients' | 'cc', max: number, requestId: string): RoleBinding[] {
  if (!Array.isArray(raw)) throw bad(requestId, `${field} must be an array`, { field, reason: `${field}_invalid` });
  if (raw.length > max) throw bad(requestId, `at most ${max} ${field}`, { field, reason: field === 'cc' ? 'too_many_copy_recipients' : 'too_many_signers', max });
  return raw.map((r: unknown, index: number) => {
    const o = (typeof r === 'object' && r !== null ? r : {}) as Record<string, unknown>;
    const role_key = typeof o['role_key'] === 'string' ? o['role_key'] : '';
    const name = typeof o['name'] === 'string' ? o['name'].trim() : '';
    const email = typeof o['email'] === 'string' ? o['email'].trim() : '';
    if (role_key.length === 0 || role_key.length > 40) throw bad(requestId, `${field} ${index + 1} needs a role_key`, { field: `${field}.role_key`, index, reason: 'role_key_required' });
    if (name.length === 0 || name.length > MAX_TITLE) throw bad(requestId, `${field} ${index + 1} needs a name`, { field: `${field}.name`, index, reason: 'name_required' });
    if (!EMAIL_RE.test(email) || email.length > 254) throw bad(requestId, `${field} ${index + 1} needs a valid email`, { field: `${field}.email`, index, reason: 'email_invalid' });
    return { role_key, name, email };
  });
}

@Injectable()
export class SenderTemplatesService {
  constructor(
    @Inject(DOCUMENT_TEMPLATES_PORT) private readonly documents: DocumentTemplatesPort,
    private readonly gate: SignFeatureGate,
    private readonly context: SenderContextService,
    private readonly repo: EsignSenderRepository,
    private readonly envelopes: SenderEnvelopeService,
    // Feature-Parity 1.1 — whether the tenant's Sign plan includes templates (P-6).
    private readonly entitlements: SignTemplateEntitlementService,
    // M-A12 W1-F — per-user template favorites.
    @Optional() private readonly userData?: SignUserProfileRepository,
  ) {}

  // Launch availability first (an unavailable feature is unavailable to everyone), then the
  // session's template permission, then the plan (Feature-Parity 1.1: Free never, P-6).
  // TEMPLATE-PRODUCT-1 §8 — public: the Studio / "Use as it is" routes apply the same gate.
  async assertMayUse(auth: AuthContextType, requestId: string): Promise<void> {
    this.gate.assertAvailable(SIGN_TEMPLATES_FEATURE, requestId);
    if (!auth.scopes.includes(DOCUMENT_TEMPLATE_READ_SCOPE)) {
      throw new AramoError('INSUFFICIENT_PERMISSIONS', 'You do not have access to document templates', 403, {
        requestId,
        details: { missing_scopes: [DOCUMENT_TEMPLATE_READ_SCOPE] },
      });
    }
    const plan = await this.entitlements.of(auth.tenant_id);
    if (plan.kind === 'NOT_SUBSCRIBED') {
      throw new AramoError('ESIGN_NOT_SUBSCRIBED', 'Templates need an Aramo Sign plan', 403, { requestId, details: { reason: 'NOT_SUBSCRIBED' } });
    }
    if (plan.kind === 'NONE') {
      throw new AramoError('ESIGN_FEATURE_NOT_AVAILABLE', 'Templates are not included in your Aramo Sign plan', 403, {
        requestId,
        details: { feature_key: SIGN_TEMPLATES_FEATURE, reason: plan.reason === 'free_plan' ? 'templates_not_in_plan' : 'subscription_inactive', plan_key: plan.plan_key },
      });
    }
  }

  // Aramo Sign Mobile M-A12 W1-F — each item also carries `favorite` (this user's) and
  // `ownership`. TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 1, L-1 — `ownership` is the ONE
  // grouping rule (@aramo/sign-client templateSection): the account's own template (TENANT) =
  // "mine"; for a PERSONAL account an Aramo fixed form is "mine" too (as on web); every other
  // Aramo template = "shared". A Business account keeps owner_scope alone.
  async list(auth: AuthContextType, requestId: string) {
    await this.assertMayUse(auth, requestId);
    const out = await this.documents.list({ tenant_id: auth.tenant_id, requestId });
    const favorites = (await this.userData?.favoriteTemplateIds(auth.tenant_id, auth.sub).catch(() => null)) ?? new Set<string>();
    const accountKind = await this.context.tenantKind(auth.tenant_id, requestId);
    return {
      ...out,
      items: out.items.map((t) => ({ ...t, favorite: favorites.has(t.template_id), ownership: templateSection(t, accountKind) })),
    };
  }

  // M-A12 W1-F — mark / unmark a template the caller can see as a favorite (per user,
  // idempotent). A template outside the caller's list reads as not found.
  async setFavorite(auth: AuthContextType, template_id: string, favorite: boolean, requestId: string): Promise<void> {
    await this.assertMayUse(auth, requestId);
    if (!UUID_RE.test(template_id)) throw bad(requestId, 'template id must be a uuid', { field: 'id' });
    if (this.userData === undefined) throw new AramoError('ESIGN_FEATURE_NOT_AVAILABLE', 'Favorites are not available', 503, { requestId, details: { reason: 'favorites_unavailable' } });
    if (!favorite) {
      await this.userData.removeFavorite(auth.tenant_id, auth.sub, template_id);
      return;
    }
    const visible = await this.documents.list({ tenant_id: auth.tenant_id, requestId });
    if (!visible.items.some((t) => t.template_id === template_id)) throw new AramoError('NOT_FOUND', 'Template not found', 404, { requestId });
    await this.userData.addFavorite(auth.tenant_id, auth.sub, template_id);
  }

  async preview(auth: AuthContextType, template_id: string, body: { values?: unknown; include_pdf?: unknown }, requestId: string) {
    await this.assertMayUse(auth, requestId);
    if (!UUID_RE.test(template_id)) throw bad(requestId, 'template id must be a uuid', { field: 'id' });
    // FIXED-PREVIEW-1 A1-2 — the app asks for the PDF (a boolean when given; sent only when true).
    const include_pdf = body?.include_pdf;
    if (include_pdf !== undefined && include_pdf !== null && typeof include_pdf !== 'boolean') throw bad(requestId, 'include_pdf must be true or false', { field: 'include_pdf' });
    const preview = await this.documents.preview({
      tenant_id: auth.tenant_id,
      template_id,
      body: { values: textValues(body?.values, requestId), ...(include_pdf === true ? { include_pdf: true } : {}) },
      requestId,
    });
    // TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 5, L-2 — a PERSONAL account's preview header is
    // the Personal workspace label (as the gallery preview), never the stored tenant handle.
    const letterhead = preview?.letterhead as SignTemplatePreviewResponse['letterhead'] | undefined;
    if (letterhead === undefined || (await this.context.tenantKind(auth.tenant_id, requestId)) !== 'PERSONAL') return preview;
    return { ...preview, letterhead: { ...letterhead, organization_name: await this.context.personalLabelOf(auth.sub) } };
  }

  // Public API Phase 1 (R-3) — `provenance` is set only by the Sign API (the calling application).
  async createEnvelope(auth: AuthContextType, body: FromTemplateBody, requestId: string, provenance?: DraftProvenance) {
    await this.assertMayUse(auth, requestId);
    if (!auth.scopes.includes(ESIGN_CREATE_SCOPE)) {
      throw new AramoError('INSUFFICIENT_PERMISSIONS', 'You cannot create envelopes', 403, { requestId, details: { missing_scopes: [ESIGN_CREATE_SCOPE] } });
    }
    await this.context.assertCanAuthor(auth, requestId);

    // Validate everything BEFORE the render (a refused request leaves no Document behind).
    const template_id = body?.template_id;
    if (typeof template_id !== 'string' || !UUID_RE.test(template_id)) throw bad(requestId, 'template_id must be a uuid', { field: 'template_id' });
    const values = textValues(body?.values, requestId);
    let subject: string | undefined;
    if (body?.subject !== undefined && body.subject !== null) {
      if (typeof body.subject !== 'string') throw bad(requestId, 'subject must be text', { field: 'subject' });
      const t = body.subject.trim();
      if (t.length > MAX_TITLE) throw bad(requestId, `subject must be at most ${MAX_TITLE} characters`, { field: 'subject' });
      if (t.length > 0) subject = t;
    }
    let idempotency_key: string = randomUUID();
    if (body?.idempotency_key !== undefined && body.idempotency_key !== null) {
      if (typeof body.idempotency_key !== 'string' || !IDEMPOTENCY_KEY_RE.test(body.idempotency_key)) {
        throw bad(requestId, 'idempotency_key must be 8-128 of A-Z a-z 0-9 _ -', { field: 'idempotency_key' });
      }
      idempotency_key = body.idempotency_key;
    }
    // M-A12 W1-A — self mode: the template's signer role is bound to the caller.
    const mode = body?.mode ?? 'standard';
    if (mode !== 'standard' && mode !== 'self') throw bad(requestId, 'mode must be standard or self', { field: 'mode', reason: 'invalid_mode' });
    if (mode === 'self') return this.createSelf(auth, { template_id, values, subject, idempotency_key, body, provenance }, requestId);
    // M-A6 §3.5 — `recipients` (multi-role) and the single `signer` are mutually exclusive.
    const multi = (body?.recipients !== undefined && body.recipients !== null) || (body?.cc !== undefined && body.cc !== null);
    if (multi && body?.signer !== undefined && body.signer !== null) {
      throw bad(requestId, 'Use either signer or recipients, not both', { field: 'recipients', reason: 'signer_and_recipients' });
    }
    if (multi) return this.createMultiRole(auth, { template_id, values, subject, idempotency_key, body, provenance }, requestId);
    if (body?.routing_mode !== undefined || body?.message !== undefined) {
      throw bad(requestId, 'routing_mode and message apply to recipients', { field: 'recipients', reason: 'recipients_required' });
    }
    let signer: { name: string; email: string } | null = null;
    if (body?.signer !== undefined && body.signer !== null) {
      const o = body.signer as Record<string, unknown>;
      const name = typeof o['name'] === 'string' ? o['name'].trim() : '';
      const email = typeof o['email'] === 'string' ? o['email'].trim() : '';
      if (name.length === 0 || name.length > MAX_TITLE) throw bad(requestId, 'signer needs a name', { field: 'signer.name' });
      if (!EMAIL_RE.test(email) || email.length > 254) throw bad(requestId, 'signer needs a valid email', { field: 'signer.email' });
      signer = { name, email };
      // M-A6 §3.5 — a template with signing roles is bound role by role (recipients); the
      // single signer would get every role's block. Refused before the render.
      const listed = (await this.documents.list({ tenant_id: auth.tenant_id, requestId })).items.find((t) => t.template_id === template_id);
      if (listed !== undefined && (listed.signing?.roles.length ?? 0) > 0) {
        throw bad(requestId, 'This template has signing roles. Add a recipient for each role instead.', { field: 'signer', reason: 'template_has_roles' });
      }
    }

    // 1. apps/ats-service renders + freezes the Document (pinned version, tenant branding).
    const rendered = await this.documents.render({
      tenant_id: auth.tenant_id,
      template_id,
      idempotency_key,
      body: { values, created_by: auth.sub, client_id: null },
      requestId,
    });

    // TEMPLATE-FIELDS-1 F-12 — the single-signer path carries no field definitions, so a template
    // with fields placed in its text is refused here (bind its signing roles instead), never sent
    // without them. The frozen Document stays unused.
    if ((rendered.inline_fields ?? []).length > 0) {
      throw new AramoError('VALIDATION_ERROR', 'This template places fields for its signing roles. Add a recipient for each role instead.', 422, {
        requestId,
        details: { reason: 'signing_roles_required', keys: (rendered.inline_fields ?? []).map((f) => f.field_key) },
      });
    }

    // 2. A Sign console draft holding the frozen revision as its CORE_REF source.
    const title = rendered.title.slice(0, MAX_TITLE);
    const env = await this.repo.createDraft({
      ...(provenance !== undefined ? { provenance } : {}),
      tenant_id: auth.tenant_id,
      subject: subject ?? title,
      created_by: auth.sub,
      // M-A6 §3.6 — provenance: the template + exact version the document was rendered from.
      template_ref: rendered.template_id,
      template_version_ref: rendered.template_version_id,
    });
    const doc = await this.repo.addDraftCoreRefDocument({
      tenant_id: auth.tenant_id,
      envelope_id: env.id,
      actor_ref: auth.sub,
      title,
      document_ref: rendered.document_id,
      document_revision_ref: rendered.document_revision_ref,
      source_sha256: rendered.source_sha256,
    });

    // 3. Optional first signer: the template's signature area (drawn by the renderer on the
    //    frozen bytes) is placed for them; the sender can add signers and fields next.
    if (signer !== null) {
      const withSigner = await this.envelopes.replaceRecipients(auth, env.id, { recipients: [signer] }, requestId);
      const signer_id = withSigner.recipients[0]?.id;
      const single = rendered.signature_fields.filter((f) => f.role_key === undefined);
      if (signer_id !== undefined && single.length > 0) {
        await this.envelopes.replaceFields(
          auth,
          env.id,
          {
            fields: single.map((f) => ({
              envelope_document_id: doc.id,
              signer_id,
              field_type: f.field_type,
              page_number: f.page_number,
              x: f.x,
              y: f.y,
              width: f.width,
              height: f.height,
              required: true,
            })),
          },
          requestId,
        );
      }
    }

    return {
      envelope: await this.envelopes.detail(auth, env.id, requestId),
      template: { template_id: rendered.template_id, version_id: rendered.template_version_id, version_number: rendered.version_number },
      suggested_fields: rendered.signature_fields,
      field_definitions: rendered.field_definitions,
      signing: rendered.signing ?? null,
    };
  }

  // Aramo Sign Mobile M-A12 W1-A — "Sign a document" from a template. The draft is a SELF
  // envelope whose one recipient is the caller (verified account email, bound to them; the
  // same rules as POST /v1/sign/sender/envelopes with mode "self"): no other recipient, no
  // invitation, no allowance use. The template's single signer role (the first, when there
  // are several) is bound to the caller; a template whose fields need more than one signer
  // role is refused 422 self_sign_single_recipient (before any envelope is created).
  private async createSelf(
    auth: AuthContextType,
    input: { template_id: string; values: Record<string, string>; subject: string | undefined; idempotency_key: string; body: FromTemplateBody; provenance?: DraftProvenance | undefined },
    requestId: string,
  ) {
    const { body } = input;
    const present = (v: unknown): boolean => v !== undefined && v !== null;
    if (present(body.signer) || present(body.recipients) || present(body.cc)) throw selfSignSingleRecipient(requestId);
    if (present(body.routing_mode)) throw bad(requestId, 'routing_mode applies to recipients', { field: 'routing_mode', reason: 'recipients_required' });
    const me = await this.envelopes.selfRecipient(auth, requestId);
    const item = (await this.documents.list({ tenant_id: auth.tenant_id, requestId })).items.find((t) => t.template_id === input.template_id);
    if (item === undefined) {
      throw new AramoError('TEMPLATE_NOT_FOUND', `template ${input.template_id} is not available to this organization`, 404, { requestId, details: { reason: 'not_a_usable_template' } });
    }
    const listedSigners = (item.signing?.roles ?? []).filter((r) => r.kind === 'SIGNER').sort((a, b) => a.order - b.order);
    const rendered = await this.documents.render({
      tenant_id: auth.tenant_id,
      template_id: input.template_id,
      idempotency_key: input.idempotency_key,
      body: { values: input.values, created_by: auth.sub, client_id: null },
      requestId,
    });
    // TEMPLATE-FIELDS-1 F-12 — a field placed in the text arrives with its render position, or
    // the request is refused (never silently skipped).
    assertInlineFieldsPlaced(rendered, requestId);
    // FIELD-PARITY-1 P1-4 — every signer field is carried with its settings, or the request is
    // refused before the envelope is created (the frozen Document stays unused).
    assertTemplateFieldsCarried(rendered.field_definitions, requestId, inlineKeysOf(rendered));
    // The signer roles the fields need. More than one ⇒ refused (the frozen Document stays unused).
    const needed = new Set<string>();
    for (const f of rendered.signature_fields) if (f.role_key !== undefined) needed.add(f.role_key);
    for (const d of rendered.field_definitions) if (d.signer_role !== null) needed.add(d.signer_role);
    const signerKeys = new Set((rendered.signing?.roles ?? item.signing?.roles ?? []).filter((r) => r.kind === 'SIGNER').map((r) => r.role_key));
    const neededSigners = [...needed].filter((k) => signerKeys.size === 0 || signerKeys.has(k));
    if (neededSigners.length > 1) throw selfSignSingleRecipient(requestId);
    const role = neededSigners[0] ?? listedSigners[0]?.role_key ?? null;

    const title = rendered.title.slice(0, MAX_TITLE);
    const env = await this.repo.createDraft({
      ...(input.provenance !== undefined ? { provenance: input.provenance } : {}),
      tenant_id: auth.tenant_id,
      subject: (input.subject ?? rendered.signing?.default_subject ?? title).slice(0, MAX_TITLE),
      created_by: auth.sub,
      template_ref: rendered.template_id,
      template_version_ref: rendered.template_version_id,
      envelope_mode: 'SELF',
    });
    const doc = await this.repo.addDraftCoreRefDocument({
      tenant_id: auth.tenant_id,
      envelope_id: env.id,
      actor_ref: auth.sub,
      title,
      document_ref: rendered.document_id,
      document_revision_ref: rendered.document_revision_ref,
      source_sha256: rendered.source_sha256,
    });
    const signers = await this.repo.replaceDraftRecipients({
      tenant_id: auth.tenant_id,
      envelope_id: env.id,
      recipients: [{ name: me.name, email: me.email, recipient_kind: 'SIGNER', copy_delivery: null, bound_user_id: auth.sub, witness_for_index: null }],
    });
    const signer_id = signers[0]?.id;
    const mine = (key: string | null | undefined): boolean => key === undefined || key === null || key === role;
    const fields: Array<Record<string, unknown>> = [];
    if (signer_id !== undefined) {
      for (const f of rendered.signature_fields) {
        if (!mine(f.role_key)) continue;
        fields.push({ envelope_document_id: doc.id, signer_id, field_type: f.field_type, page_number: f.page_number, x: f.x, y: f.y, width: f.width, height: f.height, required: true });
      }
      const inlineSelf = inlineKeysOf(rendered);
      for (const d of rendered.field_definitions) {
        // TEMPLATE-FIELDS-1 F-7 — a sender-filled field in the text has no role: in self mode the
        // sender is the signer.
        const owner = d.signer_role ?? (inlineSelf.has(d.field_key) && d.sender_filled === true ? role : null);
        if (owner === null || owner !== role) continue;
        if (d.page_number === null || d.x === null || d.y === null || d.width === null || d.height === null) continue;
        fields.push({
          envelope_document_id: doc.id,
          signer_id,
          field_type: carriedField(d).field_type,
          page_number: d.page_number,
          x: d.x,
          y: d.y,
          width: d.width,
          height: d.height,
          required: d.required,
          // FIELD-PARITY-1 P1-4 — the settings the type takes (the sender rules re-check them).
          // FIELD-PARITY-2 B-10 (ruling C-7) — without the condition: self-sign has none, so every
          // field is shown (and required as authored). The field_key is carried as for a send.
          ...withoutCondition(senderSettingsOf(d)),
          field_key: d.field_key,
        });
      }
      if (fields.length > 0) await this.envelopes.replaceFields(auth, env.id, { fields }, requestId);
    }
    return {
      envelope: await this.envelopes.detail(auth, env.id, requestId),
      template: { template_id: rendered.template_id, version_id: rendered.template_version_id, version_number: rendered.version_number },
      suggested_fields: rendered.signature_fields,
      field_definitions: rendered.field_definitions,
      signing: rendered.signing ?? null,
      mode: 'self' as const,
      bound_role_key: role,
    };
  }

  // Amendment M-A6 §3.5 — from-template with role binding. Everything that can be refused
  // is refused BEFORE the render (a refused request leaves no Document behind): the
  // template's roles are read from the Documents list (the same set the user chose from).
  private async createMultiRole(
    auth: AuthContextType,
    input: { template_id: string; values: Record<string, string>; subject: string | undefined; idempotency_key: string; body: FromTemplateBody; provenance?: DraftProvenance | undefined },
    requestId: string,
  ) {
    const { body } = input;
    const recipients = roleBindings(body.recipients ?? [], 'recipients', MAX_SIGNERS, requestId);
    const cc = body.cc === undefined || body.cc === null ? [] : roleBindings(body.cc, 'cc', MAX_COPY_RECIPIENTS, requestId);
    let routing: 'PARALLEL' | 'SEQUENTIAL' | undefined;
    if (body.routing_mode !== undefined && body.routing_mode !== null) {
      if (!(ROUTING_MODES as readonly unknown[]).includes(body.routing_mode)) {
        throw bad(requestId, 'routing_mode must be PARALLEL or SEQUENTIAL', { field: 'routing_mode', reason: 'routing_mode_invalid' });
      }
      routing = body.routing_mode as 'PARALLEL' | 'SEQUENTIAL';
    }
    const message = body.message === undefined ? undefined : sanitizeMessage(body.message, requestId);
    // Emails are distinct across every recipient, signing and copy (M-A5 §1.4).
    const seen = new Set<string>();
    for (const [i, r] of [...recipients, ...cc].entries()) {
      const k = r.email.toLowerCase();
      if (seen.has(k)) throw bad(requestId, `${r.email} is on this envelope twice`, { field: 'email', index: i, reason: 'duplicate_email' });
      seen.add(k);
    }

    const list = await this.documents.list({ tenant_id: auth.tenant_id, requestId });
    const item = list.items.find((t) => t.template_id === input.template_id);
    if (item === undefined) {
      throw new AramoError('TEMPLATE_NOT_FOUND', `template ${input.template_id} is not available to this organization`, 404, {
        requestId,
        details: { reason: 'not_a_usable_template' },
      });
    }
    const signing = item.signing ?? null;
    const bound = this.bindRoles(signing, recipients, cc, requestId);

    const rendered = await this.documents.render({
      tenant_id: auth.tenant_id,
      template_id: input.template_id,
      idempotency_key: input.idempotency_key,
      body: { values: input.values, created_by: auth.sub, client_id: null },
      requestId,
    });
    // The version rendered must carry the roles that were bound (a version published in
    // between is refused, never silently re-bound).
    if (!sameRoles(signing, rendered.signing ?? null)) {
      throw new AramoError('TEMPLATE_VERSION_NOT_ACTIVE', 'The template changed while the envelope was being created. Try again.', 409, { requestId, details: { reason: 'template_roles_changed' } });
    }
    // TEMPLATE-PRODUCT-1 §7.4 — an Aramo fixed form is ONLY its placed fields (no drawn
    // signature block): every field must be placeable for a bound signing role and every signing
    // role must receive one, else the request is refused before the envelope is created (the
    // frozen Document stays unused), never silently left without a field.
    if (rendered.template_kind === 'FIXED_FORM') assertFixedFormPlaceable(rendered.field_definitions, bound, requestId);
    // TEMPLATE-FIELDS-1 F-12 — a field placed in the text arrives with its render position, or
    // the request is refused (never silently skipped).
    assertInlineFieldsPlaced(rendered, requestId);
    // FIELD-PARITY-1 P1-4 — every signer field is carried with its settings, or refused here.
    assertTemplateFieldsCarried(rendered.field_definitions, requestId, inlineKeysOf(rendered));
    // FIELD-PARITY-2 B-9 — every condition's trigger is carried too, and the carried set holds the
    // one cross-field rule (C-6 included: the drawn signature blocks count), or refused here.
    assertConditionsCarried(rendered.field_definitions, rendered.signature_fields, new Set(bound.filter((r) => r.recipient_kind === 'SIGNER').map((r) => r.role_key)), requestId);

    const title = rendered.title.slice(0, MAX_TITLE);
    const env = await this.repo.createDraft({
      ...(input.provenance !== undefined ? { provenance: input.provenance } : {}),
      tenant_id: auth.tenant_id,
      subject: (input.subject ?? signing?.default_subject ?? title).slice(0, MAX_TITLE),
      created_by: auth.sub,
      template_ref: rendered.template_id,
      template_version_ref: rendered.template_version_id,
    });
    const doc = await this.repo.addDraftCoreRefDocument({
      tenant_id: auth.tenant_id,
      envelope_id: env.id,
      actor_ref: auth.sub,
      title,
      document_ref: rendered.document_id,
      document_revision_ref: rendered.document_revision_ref,
      source_sha256: rendered.source_sha256,
    });
    const signerKeys = new Set(bound.filter((r) => r.recipient_kind === 'SIGNER').map((r) => r.role_key));
    const fields: TemplateFieldInput[] = [];
    for (const f of rendered.signature_fields) {
      if (f.role_key === undefined || !signerKeys.has(f.role_key)) continue;
      fields.push({ envelope_document_id: doc.id, role_key: f.role_key, field_type: f.field_type, page_number: f.page_number, x: f.x, y: f.y, width: f.width, height: f.height, required: true });
    }
    // UPLOADED_PDF field definitions placed per role (TemplateFieldDefinition.signer_role).
    // TEMPLATE-FIELDS-1 F-7 — a sender-filled field placed in the text has no role: it is attached
    // to the first signing role (Sign stores every field on a recipient; the sender fills it).
    const inlineMulti = inlineKeysOf(rendered);
    const firstSigner = (signing?.roles ?? []).filter((r) => r.kind === 'SIGNER' && signerKeys.has(r.role_key)).sort((a, b) => a.order - b.order)[0]?.role_key ?? null;
    for (const d of rendered.field_definitions) {
      const roleKey = d.signer_role ?? (inlineMulti.has(d.field_key) && d.sender_filled === true ? firstSigner : null);
      if (roleKey === null || !signerKeys.has(roleKey)) continue;
      if (d.page_number === null || d.x === null || d.y === null || d.width === null || d.height === null) continue;
      // FIELD-PARITY-1 P1-4 / P3 — the template's settings, unchanged (SIGNER_NAME: NULL =
      // SIGNER_PROFILE); a CURRENCY / SIGNER_EMAIL field carried as its Sign type (R-9).
      const carried = carriedField(d);
      fields.push({
        envelope_document_id: doc.id,
        role_key: roleKey,
        field_type: carried.field_type,
        page_number: d.page_number,
        x: d.x,
        y: d.y,
        width: d.width,
        height: d.height,
        required: d.required,
        label: carried.settings.label,
        group_key: carried.settings.group_key,
        group_rule: carried.settings.group_rule,
        min_selected: carried.settings.min_selected,
        name_mode: templateNameModeOf(carried.field_type, carried.settings.name_mode),
        tooltip: carried.settings.tooltip,
        placeholder: carried.settings.placeholder,
        read_only: carried.settings.read_only,
        sender_filled: carried.settings.sender_filled,
        validation: carried.settings.validation,
        font_size: carried.settings.font_size,
        data_name: carried.settings.data_name,
        options: carried.settings.options as Readonly<Record<string, unknown>> | null,
        // FIELD-PARITY-2 B-9 — the template field_key is the envelope field_key (1:1), so a
        // condition's trigger_key needs no translation (assertConditionsCarried checked it).
        field_key: d.field_key,
        condition: carried.settings.condition,
      });
    }
    await this.repo.bindTemplateDraft({
      tenant_id: auth.tenant_id,
      envelope_id: env.id,
      routing_mode: routing ?? signing?.routing_mode ?? 'PARALLEL',
      message: message !== undefined ? message : (signing?.default_message ?? null),
      recipients: bound,
      fields,
    });

    return {
      envelope: await this.envelopes.detail(auth, env.id, requestId),
      template: { template_id: rendered.template_id, version_id: rendered.template_version_id, version_number: rendered.version_number },
      suggested_fields: rendered.signature_fields,
      field_definitions: rendered.field_definitions,
      signing: rendered.signing ?? null,
    };
  }

  // Each SIGNER role exactly once; CC roles at most once (copy recipients); signing_order
  // follows role order — signing roles first (1..N), copy recipients after them (their
  // order is for storage uniqueness only, M-A5 §1.6).
  private bindRoles(signing: SignTemplateSigning | null, recipients: readonly RoleBinding[], cc: readonly RoleBinding[], requestId: string): TemplateRecipientInput[] {
    if (signing === null) {
      throw bad(requestId, 'This template has no signing roles. Use signer instead.', { field: 'recipients', reason: 'template_has_no_roles' });
    }
    const roles = [...signing.roles].sort((a, b) => a.order - b.order);
    const byKey = new Map(roles.map((r) => [r.role_key, r]));
    const signerBound = new Map<string, RoleBinding>();
    for (const [index, r] of recipients.entries()) {
      const role = byKey.get(r.role_key);
      if (role === undefined) throw bad(requestId, `${r.role_key} is not a role of this template`, { field: 'recipients.role_key', index, reason: 'unknown_role' });
      if (role.kind !== 'SIGNER') throw bad(requestId, `${role.label} receives a copy; add it under cc`, { field: 'recipients.role_key', index, reason: 'role_not_signer' });
      if (signerBound.has(r.role_key)) throw bad(requestId, `${role.label} is bound twice`, { field: 'recipients.role_key', index, reason: 'role_bound_twice' });
      signerBound.set(r.role_key, r);
    }
    const ccBound = new Map<string, RoleBinding>();
    for (const [index, r] of cc.entries()) {
      const role = byKey.get(r.role_key);
      if (role === undefined) throw bad(requestId, `${r.role_key} is not a role of this template`, { field: 'cc.role_key', index, reason: 'unknown_role' });
      if (role.kind !== 'CC') throw bad(requestId, `${role.label} signs; add it under recipients`, { field: 'cc.role_key', index, reason: 'role_not_cc' });
      if (ccBound.has(r.role_key)) throw bad(requestId, `${role.label} is bound twice`, { field: 'cc.role_key', index, reason: 'role_bound_twice' });
      ccBound.set(r.role_key, r);
    }
    const missing = roles.filter((r) => r.kind === 'SIGNER' && !signerBound.has(r.role_key)).map((r) => r.role_key);
    if (missing.length > 0) {
      throw bad(requestId, 'Add a recipient for every signing role', { field: 'recipients', reason: 'role_unbound', missing_roles: missing });
    }
    const out: TemplateRecipientInput[] = [];
    let order = 0;
    for (const role of roles) {
      const b = signerBound.get(role.role_key);
      if (role.kind === 'SIGNER' && b !== undefined) out.push({ ...b, signing_order: ++order, recipient_kind: 'SIGNER' });
    }
    for (const role of roles) {
      const b = ccBound.get(role.role_key);
      // Template CC roles default to delivery at completion (M-A6 §3.5; the template
      // signing schema carries no copy timing).
      if (role.kind === 'CC' && b !== undefined) out.push({ ...b, signing_order: ++order, recipient_kind: 'RECEIVES_COPY', copy_delivery: 'ON_COMPLETION' });
    }
    return out;
  }
}

function sameRoles(a: SignTemplateSigning | null, b: SignTemplateSigning | null): boolean {
  if (a === null || b === null) return a === b;
  const key = (s: SignTemplateSigning): string =>
    [...s.roles]
      .sort((x, y) => x.order - y.order)
      .map((r) => `${r.role_key}:${r.kind}:${r.order}`)
      .join('|');
  return key(a) === key(b);
}

// TEMPLATE-PRODUCT-1 §7.4 — the fixed-form placement rule (see createMultiRole).
function assertFixedFormPlaceable(
  defs: readonly SignTemplateFieldDefinition[],
  bound: readonly TemplateRecipientInput[],
  requestId: string,
): void {
  const signerKeys = new Set(bound.filter((r) => r.recipient_kind === 'SIGNER').map((r) => r.role_key));
  const placed = new Set<string>();
  for (const d of defs) {
    const ok =
      d.signer_role !== null &&
      signerKeys.has(d.signer_role) &&
      FIXED_FORM_FIELD_TYPES.has(d.field_type) &&
      d.page_number !== null && d.x !== null && d.y !== null && d.width !== null && d.height !== null;
    if (!ok) {
      throw new AramoError('TEMPLATE_VERSION_NOT_ACTIVE', 'This form has a field Aramo Sign cannot place. Ask Aramo support.', 409, {
        requestId,
        details: { reason: 'fixed_form_field_unplaceable', field_key: d.field_key },
      });
    }
    placed.add(d.signer_role!);
  }
  const unplaced = [...signerKeys].filter((k) => !placed.has(k));
  if (unplaced.length > 0) {
    throw new AramoError('TEMPLATE_VERSION_NOT_ACTIVE', 'This form has a signing role with no field. Ask Aramo support.', 409, {
      requestId,
      details: { reason: 'fixed_form_role_without_field', roles: unplaced },
    });
  }
}

// FIELD-PARITY-1 (Aramo-Sign-Field-Placement-Enterprise-Parity-Directive-v1_0-LOCKED) §4 P1-4 —
// no silent drops. Every SIGNER field of the rendered template (a field with a signer role; a
// field without one is a value the renderer already printed) must be a type the template
// surface carries and carry only settings that type takes (the catalog), and its check-box /
// radio groups must hold Sign's group rule; otherwise the request is refused 409 before the
// envelope is created, naming the field. P3 (ruling R-9): CURRENCY → NUMBER with the money
// format and SIGNER_EMAIL → EMAIL are carried; IMAGE is retired (template_field_type_retired). A
// sender-filled field (S-5) is carried only while SIGN_SENDER_FILLED_FIELDS_ENABLED is on
// (setting_reason sender_filled_not_available otherwise).
// TEMPLATE-FIELDS-1 F-12 — the keys of the fields placed in the text of an editable template (the
// render reports where it drew each one).
function inlineKeysOf(rendered: Pick<SignTemplateRenderResponse, 'inline_fields'>): Set<string> {
  return new Set((rendered.inline_fields ?? []).map((f) => f.field_key));
}

// TEMPLATE-FIELDS-1 F-12 (D-5) — for a template with fields in its text, a definition without a
// position is refused 409 (field_not_placed) instead of being skipped silently.
function assertInlineFieldsPlaced(rendered: Pick<SignTemplateRenderResponse, 'inline_fields' | 'field_definitions'>, requestId: string): void {
  const inline = inlineKeysOf(rendered);
  if (inline.size === 0) return;
  const unplaced = rendered.field_definitions
    .filter((d) => inline.has(d.field_key) || d.signer_role !== null || d.sender_filled === true)
    .filter((d) => d.page_number === null || d.x === null || d.y === null || d.width === null || d.height === null)
    .map((d) => d.field_key);
  if (unplaced.length > 0) {
    throw new AramoError('TEMPLATE_VERSION_NOT_ACTIVE', 'A field in this template could not be placed. Ask your administrator to check the template.', 409, {
      requestId,
      details: { reason: 'field_not_placed', keys: unplaced },
    });
  }
}

function assertTemplateFieldsCarried(defs: readonly SignTemplateFieldDefinition[], requestId: string, inline: ReadonlySet<string> = new Set()): void {
  // TEMPLATE-FIELDS-1 F-7 — a sender-filled field in the text (no role) is carried too.
  const signerFields = defs.filter((d) => d.signer_role !== null || inline.has(d.field_key));
  const enabled = senderFilledFieldsEnabled(process.env);
  for (const d of signerFields) {
    if (RETIRED_TYPES.has(d.field_type)) {
      throw new AramoError('TEMPLATE_VERSION_NOT_ACTIVE', 'This template has a field type that is no longer supported. Ask your administrator to update the template.', 409, {
        requestId,
        details: { reason: 'template_field_type_retired', field_key: d.field_key, field_type: d.field_type },
      });
    }
    if (!TEMPLATE_FIELD_TYPES.has(d.field_type) && TEMPLATE_TYPE_MAPPING[d.field_type] === undefined) {
      throw new AramoError('TEMPLATE_VERSION_NOT_ACTIVE', 'This template has a field type Aramo Sign cannot place. Ask your administrator to update the template.', 409, {
        requestId,
        details: { reason: 'template_field_type_unsupported', field_key: d.field_key, field_type: d.field_type },
      });
    }
    const parsed = parseTemplateFieldSettings(d as unknown as Record<string, unknown>, d.field_type, { sender_filled_enabled: enabled });
    if (!parsed.ok) {
      throw new AramoError('TEMPLATE_VERSION_NOT_ACTIVE', 'This template has a field setting Aramo Sign cannot apply. Ask your administrator to update the template.', 409, {
        requestId,
        details: { reason: 'template_field_setting_unsupported', field_key: d.field_key, field_type: d.field_type, setting: parsed.refusal.setting, setting_reason: parsed.refusal.reason },
      });
    }
  }
  const [issue] = checkboxGroupIssues(
    signerFields.map((d) => ({
      field_key: d.field_key,
      signer_role: d.signer_role,
      required: d.required,
      group_key: d.group_key ?? null,
      group_rule: d.group_rule ?? null,
      min_selected: d.min_selected ?? null,
      field_type: d.field_type,
      read_only: d.read_only === true,
      sender_filled: d.sender_filled === true,
    })),
  );
  if (issue !== undefined) {
    throw new AramoError('TEMPLATE_VERSION_NOT_ACTIVE', 'This template has a check-box group Aramo Sign cannot apply. Ask your administrator to update the template.', 409, {
      requestId,
      details: { reason: 'template_field_setting_unsupported', group_key: issue.group_key, setting_reason: issue.reason },
    });
  }
}

/**
 * FIELD-PARITY-1 P3 — a template field as the envelope field it becomes: its Sign type (R-9
 * mapping: CURRENCY → NUMBER with the money options, SIGNER_EMAIL → EMAIL) and its parsed
 * settings. Called after assertTemplateFieldsCarried, so the parse cannot fail.
 */
export function carriedField(d: SignTemplateFieldDefinition): { readonly field_type: string; readonly settings: TemplateFieldSettings } {
  const parsed = parseTemplateFieldSettings(d as unknown as Record<string, unknown>, d.field_type, { sender_filled_enabled: senderFilledFieldsEnabled(process.env) });
  if (!parsed.ok) throw new Error(`template field ${d.field_key}: ${parsed.refusal.reason}`);
  const mapped = TEMPLATE_TYPE_MAPPING[d.field_type];
  if (mapped === undefined) return { field_type: d.field_type, settings: parsed.settings };
  return { field_type: mapped.field_type, settings: { ...parsed.settings, options: (mapped.options ?? parsed.settings.options) as TemplateFieldSettings['options'] } };
}

// FIELD-PARITY-2 B-10 (ruling C-7) — a self-sign field carries no condition.
function withoutCondition(settings: Record<string, unknown>): Record<string, unknown> {
  const { condition: _condition, ...rest } = settings;
  return rest;
}

/**
 * FIELD-PARITY-2 B-9 — the template → envelope carry keeps each field's key 1:1 (template
 * field_key = envelope field_key), so a condition's trigger_key names the same field on the
 * envelope. Refused 409 before the envelope is created: a condition whose trigger is not carried
 * (no position, no bound signing role, or no such field: template_condition_trigger_missing), and
 * a carried set the one cross-field rule refuses (template_field_setting_unsupported, setting
 * condition, setting_reason the §4.3 reason; C-6 counts the drawn signature blocks).
 */
export function assertConditionsCarried(
  defs: readonly SignTemplateFieldDefinition[],
  signatureFields: ReadonlyArray<{ readonly field_type: string; readonly role_key?: string }>,
  signerKeys: ReadonlySet<string>,
  requestId: string,
): void {
  const carriedDefs = defs.filter(
    (d) => d.signer_role !== null && signerKeys.has(d.signer_role) && d.page_number !== null && d.x !== null && d.y !== null && d.width !== null && d.height !== null,
  );
  const withSettings = carriedDefs.map((d) => ({ d, settings: carriedField(d).settings }));
  if (!withSettings.some((x) => x.settings.condition !== null)) return;
  const keys = new Set(carriedDefs.map((d) => d.field_key));
  for (const { d, settings } of withSettings) {
    if (settings.condition !== null && !keys.has(settings.condition.trigger_key)) {
      throw new AramoError('TEMPLATE_VERSION_NOT_ACTIVE', 'This template has a field shown only for an answer Aramo Sign cannot place. Ask your administrator to update the template.', 409, {
        requestId,
        details: { reason: 'template_condition_trigger_missing', field_key: d.field_key, trigger_key: settings.condition.trigger_key },
      });
    }
  }
  const [issue] = fieldConditionIssues([
    ...signatureFields.filter((f) => f.role_key !== undefined && signerKeys.has(f.role_key)).map((f) => ({ field_key: null, field_type: f.field_type, signer: f.role_key ?? null, condition: null })),
    ...withSettings.map(({ d, settings }) => ({
      field_key: d.field_key,
      field_type: carriedField(d).field_type,
      signer: d.signer_role,
      condition: settings.condition,
      options: settings.options,
      sender_filled: settings.sender_filled,
    })),
  ]);
  if (issue !== undefined) {
    throw new AramoError('TEMPLATE_VERSION_NOT_ACTIVE', 'This template has a field setting Aramo Sign cannot apply. Ask your administrator to update the template.', 409, {
      requestId,
      details: { reason: 'template_field_setting_unsupported', ...(issue.field_key !== null ? { field_key: issue.field_key } : {}), setting: 'condition', setting_reason: issue.reason },
    });
  }
}

// FIELD-PARITY-1 P1-4 / P3 — a template field's settings as sender-API members (PUT …/fields):
// only the ones that are set, so the sender rules (fieldConfig) accept exactly what the template
// carries; a SIGNER_NAME with no name mode is sent as the default, SIGNER_PROFILE.
function senderSettingsOf(d: SignTemplateFieldDefinition): Record<string, unknown> {
  const carried = carriedField(d);
  const out: Record<string, unknown> = { ...setFieldSettings(carried.settings) };
  delete out['name_mode'];
  const mode = templateNameModeOf(carried.field_type, carried.settings.name_mode);
  if (mode !== null) out['name_mode'] = mode;
  return out;
}

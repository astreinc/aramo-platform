import { randomUUID } from 'node:crypto';

import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import type { AuthContextType } from '@aramo/auth';
import { EMAIL_PATTERN } from '@aramo/sign-client';
import {
  ESIGN_SCOPE,
  PERSONAL_OTP_MAX_ATTEMPTS,
  PERSONAL_OTP_MAX_SENDS_PER_DAY,
  PERSONAL_OTP_RESEND_GAP_MS,
  PERSONAL_OTP_TTL_MS,
  ROBOT_CHECK_PORT,
  checkPersonalOtp,
  generatePersonalOtp,
  hashPersonalOtp,
  mayResendPersonalOtp,
  type RobotCheckPort,
} from '@aramo/identity-contracts';
import {
  EsignService,
  FORM_CODES_PER_FORM_PER_HOUR,
  FORM_DUPLICATE_WINDOW_DEFAULT_DAYS,
  FORM_DUPLICATE_WINDOW_MAX_DAYS,
  FORM_MAX_RESPONSES_CAP,
  FORM_MAX_RESPONSES_DEFAULT,
  FORM_NAME_MAX,
  FORM_RESPONSE_UNSENT_RETENTION_MS,
  SIGNING_NOTIFICATION_PORT,
  SignFormRepository,
  formDisplayStatus,
  formEmailClash,
  formEmailHash,
  formLinkToken,
  formPublishIssue,
  formRefusal,
  formTemplateIssue,
  generateFormLinkNonce,
  hashFormLinkToken,
  isFormLinkToken,
  respondentRoleOf,
  signBaseUrl,
  withinDuplicateWindow,
  type FormIneligibleReason,
  type FormPresetRole,
  type FormRefusal,
  type FormTemplateFacts,
  type SignFormRow,
  type SigningNotificationPort,
} from '@aramo/sign';
import type { SignTemplateSummary } from '@aramo/documents-contracts';

import { DOCUMENT_TEMPLATES_PORT, type DocumentTemplatesPort } from '../document-templates-http.adapter.js';
import { SIGN_CURRENT_AUTHORIZATION, type SignCurrentAuthorization } from '../integrations/user-grant-token.service.js';
import { SIGN_FORMS_FEATURE, SignFeatureGate } from '../sign-feature.gate.js';
import { ESIGN_CREATE_SCOPE, ESIGN_SEND_SCOPE } from '../sender/envelope-actions.js';
import { DOCUMENT_TEMPLATE_READ_SCOPE, SenderContextService } from '../sender/sender-context.service.js';
import { SenderEnvelopeService } from '../sender/sender-envelope.service.js';
import { SenderTemplatesService } from '../sender/sender-templates.service.js';

// Aramo-Sign-Forms-1-Directive-v1_0-LOCKED (b4154667) — Sign Forms: a template published as a PUBLIC
// signing link. The publisher's side (R-2, signed in) and the public side (R-3, signed out) live here;
// the rules are in @aramo/sign (form-rules.ts), the tables in SignFormRepository.
//
// A response never builds its own envelope path: it runs the SAME from-template create and the SAME
// send a signed-in sender uses, under a context built for the PUBLISHER whose scopes are re-read from
// org-service at every response (R-4, fail closed). So every gate that applies to a normal send
// applies to a form response (readiness, legal acceptance, the Personal risk gate with the
// RESPONDENT's address, the envelope allowance). No envelope exists — and nothing is counted —
// until the respondent proved their email with a code (F-D3).

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME_MAX = 200;
const MAX_PRESETS = 10;

function bad(requestId: string, message: string, details: Record<string, unknown>): AramoError {
  return new AramoError('VALIDATION_ERROR', message, 400, { requestId, details });
}

function notFound(requestId: string): AramoError {
  return new AramoError('NOT_FOUND', 'Form not found', 404, { requestId, details: { reason: 'form_not_found' } });
}

// The ONE public refusal: what the respondent sees (nothing about why a form paused is revealed).
const REFUSAL_MESSAGE: Record<FormRefusal, string> = {
  not_found: 'This form is not available.',
  paused: 'This form is not accepting responses right now.',
  expired: 'This form is no longer accepting responses.',
  limit_reached: 'This form is no longer accepting responses.',
};

function publicRefusal(r: FormRefusal, requestId: string): AramoError {
  if (r === 'not_found') return new AramoError('NOT_FOUND', REFUSAL_MESSAGE[r], 404, { requestId, details: { reason: 'form_not_found' } });
  return new AramoError('INVALID_REQUEST', REFUSAL_MESSAGE[r], 409, { requestId, details: { reason: `form_${r}` } });
}

function notEligible(reason: FormIneligibleReason, requestId: string, detail?: string): AramoError {
  return new AramoError('VALIDATION_ERROR', ELIGIBILITY_MESSAGE[reason], 422, { requestId, details: { reason: 'form_template_not_eligible', eligibility: reason, ...(detail !== undefined ? { detail } : {}) } });
}

// R-2 — the reason a template cannot become a form, as the picker shows it.
export const ELIGIBILITY_MESSAGE: Record<FormIneligibleReason, string> = {
  template_has_no_roles: 'This template has no signing roles. Add roles to it in the template editor first.',
  no_signer_role: 'This template has no role that signs.',
  respondent_role_has_no_field: 'The first signing role has no fields to fill or sign.',
  signer_role_has_no_field: 'Every signing role needs at least one field.',
  sender_filled_fields: 'This template has fields the sender fills in. Forms cannot use those yet.',
  preset_missing: 'Name a person for every other signing role.',
  preset_unknown_role: 'A person is set for a role this template does not have.',
  preset_for_respondent: 'The first signing role is filled in by the person who opens the link.',
  value_missing: 'Fill in every value the template asks the sender for.',
};

function text(raw: unknown, field: string, max: number, requestId: string, required = true): string | undefined {
  if (raw === undefined || raw === null) {
    if (required) throw bad(requestId, `${field} is required`, { field, reason: `${field}_required` });
    return undefined;
  }
  if (typeof raw !== 'string') throw bad(requestId, `${field} must be text`, { field, reason: `${field}_invalid` });
  const t = raw.trim();
  if (t.length === 0 || t.length > max) throw bad(requestId, `${field} must be 1 to ${max} characters`, { field, reason: `${field}_invalid` });
  return t;
}

function email(raw: unknown, field: string, requestId: string): string {
  const e = typeof raw === 'string' ? raw.trim() : '';
  if (!EMAIL_PATTERN.test(e) || e.length > 254) throw bad(requestId, 'Enter a valid email address', { field, reason: 'email_invalid' });
  return e;
}

function intIn(raw: unknown, field: string, min: number, max: number, fallback: number | undefined, requestId: string): number | undefined {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) throw bad(requestId, `${field} must be a whole number from ${min} to ${max}`, { field, reason: `${field}_invalid`, min, max });
  return raw;
}

function presetsOf(raw: unknown, field: 'recipients' | 'cc', requestId: string): FormPresetRole[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_PRESETS) throw bad(requestId, `${field} must be a list of at most ${MAX_PRESETS}`, { field, reason: `${field}_invalid` });
  return raw.map((r: unknown, index: number) => {
    const o = (typeof r === 'object' && r !== null ? r : {}) as Record<string, unknown>;
    const role_key = typeof o['role_key'] === 'string' ? o['role_key'] : '';
    if (role_key.length === 0 || role_key.length > 40) throw bad(requestId, `${field} ${index + 1} needs a role_key`, { field: `${field}.role_key`, index, reason: 'role_key_required' });
    const name = text(o['name'], `${field}.name`, NAME_MAX, requestId) as string;
    return { role_key, name, email: email(o['email'], `${field}.email`, requestId) };
  });
}

function valuesOf(raw: unknown, requestId: string): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw bad(requestId, 'values must be an object of text values', { field: 'values', reason: 'values_invalid' });
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== 'string') throw bad(requestId, `value for ${k} must be text`, { field: 'values', key: k, reason: 'values_invalid' });
    out[k] = v;
  }
  return out;
}

function dateOrNull(raw: unknown, field: string, requestId: string): Date | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const d = typeof raw === 'string' ? new Date(raw) : null;
  if (d === null || Number.isNaN(d.getTime())) throw bad(requestId, `${field} must be a date and time`, { field, reason: `${field}_invalid` });
  return d;
}

export interface SignFormView {
  id: string;
  name: string;
  template_id: string;
  template_name: string | null;
  template_version_id: string;
  newer_template_version: boolean;
  respondent_role_key: string;
  recipients: FormPresetRole[];
  cc: FormPresetRole[];
  values: Record<string, string>;
  routing_mode: 'PARALLEL' | 'SEQUENTIAL';
  max_responses: number;
  responses_used: number;
  valid_until: string | null;
  duplicate_window_days: number;
  status: 'ACTIVE' | 'PAUSED' | 'EXPIRED' | 'LIMIT_REACHED' | 'CLOSED';
  pause_reason: SignFormRow['pause_reason'];
  link_url: string | null;
  owner_user_id: string;
  mine: boolean;
  created_at: string;
  updated_at: string;
}

export interface PublicFormView {
  form_name: string;
  account_name: string;
  state: 'open' | 'paused' | 'expired' | 'limit_reached';
  // The robot check runs on start (F-D4): the page renders the challenge when true.
  robot_check: boolean;
}

/** In-memory per-address budget for the public steps (the nginx edge limits too). */
export class FormPublicBudget {
  private readonly windows = new Map<string, { start: number; count: number }>();
  allow(key: string, now: number, max = 20, windowMs = 60 * 60 * 1000): boolean {
    const w = this.windows.get(key);
    if (w === undefined || now - w.start >= windowMs) {
      if (this.windows.size > 50_000) this.windows.clear();
      this.windows.set(key, { start: now, count: 1 });
      return true;
    }
    if (w.count >= max) return false;
    w.count += 1;
    return true;
  }
}

@Injectable()
export class SignFormsService {
  private readonly logger = new Logger(SignFormsService.name);
  private readonly budget = new FormPublicBudget();

  constructor(
    private readonly forms: SignFormRepository,
    private readonly gate: SignFeatureGate,
    private readonly context: SenderContextService,
    private readonly templates: SenderTemplatesService,
    private readonly envelopes: SenderEnvelopeService,
    @Inject(DOCUMENT_TEMPLATES_PORT) private readonly documents: DocumentTemplatesPort,
    @Inject(SIGN_CURRENT_AUTHORIZATION) private readonly authorization: SignCurrentAuthorization,
    @Inject(ROBOT_CHECK_PORT) private readonly robot: RobotCheckPort,
    @Optional() private readonly engine?: EsignService,
    @Optional() @Inject(SIGNING_NOTIFICATION_PORT) private readonly notifier?: SigningNotificationPort,
  ) {}

  // ── Publisher side (signed in) ─────────────────────────────────────────────

  /** R-2 — Forms are launched, the plan includes templates, and the caller may use templates, create and send. */
  async assertMayManage(auth: AuthContextType, requestId: string): Promise<void> {
    this.gate.assertAvailable(SIGN_FORMS_FEATURE, requestId);
    await this.templates.assertMayUse(auth, requestId);
    const missing = [ESIGN_CREATE_SCOPE, ESIGN_SEND_SCOPE].filter((s) => !auth.scopes.includes(s));
    if (missing.length > 0) throw new AramoError('INSUFFICIENT_PERMISSIONS', 'You cannot publish forms', 403, { requestId, details: { missing_scopes: missing } });
    await this.context.assertCanAuthor(auth, requestId);
  }

  private manageAll(auth: AuthContextType): boolean {
    return auth.scopes.includes(ESIGN_SCOPE.ENVELOPE_MANAGE_ALL);
  }

  private async owned(auth: AuthContextType, id: string, requestId: string): Promise<SignFormRow> {
    if (!UUID_RE.test(id)) throw notFound(requestId);
    const f = await this.forms.get(auth.tenant_id, id);
    if (f === null || (f.owner_user_id !== auth.sub && !this.manageAll(auth))) throw notFound(requestId);
    return f;
  }

  private linkUrl(f: Pick<SignFormRow, 'id' | 'link_nonce'>): string | null {
    const base = signBaseUrl();
    const secret = linkSecret();
    if (base === null || secret === null) return null;
    return `${base}/f/${formLinkToken(secret, f.id, f.link_nonce)}`;
  }

  private view(auth: AuthContextType, f: SignFormRow, templatesById: Map<string, SignTemplateSummary>, now: Date): SignFormView {
    const t = templatesById.get(f.template_ref);
    return {
      id: f.id,
      name: f.name,
      template_id: f.template_ref,
      template_name: t?.name ?? null,
      template_version_id: f.template_version_ref,
      newer_template_version: t !== undefined && t.version_id !== f.template_version_ref,
      respondent_role_key: f.respondent_role_key,
      recipients: f.preset_recipients,
      cc: f.preset_cc,
      values: f.preset_values,
      routing_mode: f.routing_mode,
      max_responses: f.max_responses,
      responses_used: f.responses_used,
      valid_until: f.valid_until?.toISOString() ?? null,
      duplicate_window_days: f.duplicate_window_days,
      status: formDisplayStatus(f, now),
      pause_reason: f.pause_reason,
      link_url: f.status === 'CLOSED' ? null : this.linkUrl(f),
      owner_user_id: f.owner_user_id,
      mine: f.owner_user_id === auth.sub,
      created_at: f.created_at.toISOString(),
      updated_at: f.updated_at.toISOString(),
    };
  }

  private async templateMap(tenant_id: string, requestId: string): Promise<Map<string, SignTemplateSummary>> {
    const list = await this.documents.list({ tenant_id, requestId, organization_values: false }).catch(() => ({ items: [] as SignTemplateSummary[] }));
    return new Map(list.items.map((t) => [t.template_id, t]));
  }

  /** R-8 — the picker: every usable template with whether it can become a form (roles only). */
  async templateChoices(auth: AuthContextType, requestId: string) {
    await this.assertMayManage(auth, requestId);
    const list = await this.documents.list({ tenant_id: auth.tenant_id, requestId, organization_values: false });
    return {
      items: list.items.map((t) => {
        const roles = (t.signing?.roles ?? null) as FormTemplateFacts['roles'];
        // The field-level checks need the rendered template; create runs them (R-2).
        const facts: FormTemplateFacts = { roles, fields_per_role: Object.fromEntries((roles ?? []).map((r) => [r.role_key, 1])), sender_filled_keys: [], sender_variable_keys: [] };
        const issue = formTemplateIssue(facts);
        return {
          template_id: t.template_id,
          name: t.name,
          template_kind: t.template_kind ?? 'EDITABLE',
          roles: roles ?? [],
          respondent_role_key: respondentRoleOf(roles)?.role_key ?? null,
          sender_variables: t.variables.filter((v) => v.source === 'SENDER' && (v.value === null || v.value.trim() === '')).map((v) => ({ key: v.key, label: v.label })),
          eligible: issue === null,
          reason: issue,
          reason_text: issue === null ? null : ELIGIBILITY_MESSAGE[issue],
        };
      }),
    };
  }

  /** R-2 — the facts the eligibility rule reads: the roles from the list, the fields from a render. */
  private async templateFacts(auth: AuthContextType, template_id: string, values: Record<string, string>, requestId: string) {
    const list = await this.documents.list({ tenant_id: auth.tenant_id, requestId, organization_values: false });
    const item = list.items.find((t) => t.template_id === template_id);
    if (item === undefined) throw new AramoError('TEMPLATE_NOT_FOUND', 'This template is not available to your account', 404, { requestId, details: { reason: 'not_a_usable_template' } });
    const rendered = await this.documents.render({ tenant_id: auth.tenant_id, template_id, values, actor_id: auth.sub, requestId });
    if (rendered.template_version_id !== item.version_id) {
      throw new AramoError('TEMPLATE_VERSION_NOT_ACTIVE', 'The template changed while the form was being saved. Try again.', 409, { requestId, details: { reason: 'template_changed' } });
    }
    const fields_per_role: Record<string, number> = {};
    for (const f of rendered.signature_fields) if (f.role_key !== undefined) fields_per_role[f.role_key] = (fields_per_role[f.role_key] ?? 0) + 1;
    for (const d of rendered.field_definitions) if (d.signer_role !== null) fields_per_role[d.signer_role] = (fields_per_role[d.signer_role] ?? 0) + 1;
    const facts: FormTemplateFacts = {
      roles: (item.signing?.roles ?? null) as FormTemplateFacts['roles'],
      fields_per_role,
      sender_filled_keys: rendered.field_definitions.filter((d) => d.sender_filled === true).map((d) => d.field_key),
      sender_variable_keys: item.variables.filter((v) => v.source === 'SENDER' && (v.value === null || v.value.trim() === '')).map((v) => v.key),
    };
    return { item, facts };
  }

  async create(auth: AuthContextType, body: Record<string, unknown> | undefined, requestId: string, now: Date = new Date()): Promise<SignFormView> {
    await this.assertMayManage(auth, requestId);
    const b = body ?? {};
    const name = text(b['name'], 'name', FORM_NAME_MAX, requestId) as string;
    const template_id = b['template_id'];
    if (typeof template_id !== 'string' || !UUID_RE.test(template_id)) throw bad(requestId, 'template_id must be a uuid', { field: 'template_id', reason: 'template_id_invalid' });
    const recipients = presetsOf(b['recipients'], 'recipients', requestId);
    const cc = presetsOf(b['cc'], 'cc', requestId);
    const values = valuesOf(b['values'], requestId);
    const max_responses = intIn(b['max_responses'], 'max_responses', 1, FORM_MAX_RESPONSES_CAP, FORM_MAX_RESPONSES_DEFAULT, requestId) as number;
    const duplicate_window_days = intIn(b['duplicate_window_days'], 'duplicate_window_days', 0, FORM_DUPLICATE_WINDOW_MAX_DAYS, FORM_DUPLICATE_WINDOW_DEFAULT_DAYS, requestId) as number;
    const valid_until = dateOrNull(b['valid_until'], 'valid_until', requestId) ?? null;
    if (valid_until !== null && valid_until.getTime() <= now.getTime()) throw bad(requestId, 'valid_until must be in the future', { field: 'valid_until', reason: 'valid_until_past' });
    const routing = b['routing_mode'] ?? 'SEQUENTIAL';
    if (routing !== 'SEQUENTIAL' && routing !== 'PARALLEL') throw bad(requestId, 'routing_mode must be SEQUENTIAL or PARALLEL', { field: 'routing_mode', reason: 'routing_mode_invalid' });
    const seen = new Set<string>();
    for (const p of [...recipients, ...cc]) {
      const k = p.email.toLowerCase();
      if (seen.has(k)) throw bad(requestId, `${p.email} is used twice`, { field: 'email', reason: 'duplicate_email' });
      seen.add(k);
    }
    if (linkSecret() === null) throw new AramoError('ESIGN_FEATURE_NOT_AVAILABLE', 'Forms are not available right now', 503, { requestId, details: { reason: 'form_link_unconfigured' } });

    const { item, facts } = await this.templateFacts(auth, template_id, values, requestId);
    const issue = formPublishIssue(facts, { presets: recipients, cc, values });
    if (issue !== null) throw notEligible(issue.reason, requestId, issue.detail);
    const respondent = respondentRoleOf(facts.roles) as NonNullable<ReturnType<typeof respondentRoleOf>>;

    const id = randomUUID();
    const nonce = generateFormLinkNonce();
    const row = await this.forms.create({
      id,
      tenant_id: auth.tenant_id,
      owner_user_id: auth.sub,
      name,
      template_ref: item.template_id,
      template_version_ref: item.version_id,
      respondent_role_key: respondent.role_key,
      preset_recipients: recipients,
      preset_cc: cc,
      preset_values: values,
      routing_mode: routing,
      max_responses,
      valid_until,
      duplicate_window_days,
      link_nonce: nonce,
      link_token_hash: hashFormLinkToken(formLinkToken(linkSecret() as string, id, nonce)),
    });
    return this.view(auth, row, new Map([[item.template_id, item]]), now);
  }

  async list(auth: AuthContextType, requestId: string, now: Date = new Date()): Promise<{ items: SignFormView[] }> {
    await this.assertMayManage(auth, requestId);
    const rows = await this.forms.list(auth.tenant_id, this.manageAll(auth) ? undefined : auth.sub);
    const templates = await this.templateMap(auth.tenant_id, requestId);
    return { items: rows.map((f) => this.view(auth, f, templates, now)) };
  }

  async get(auth: AuthContextType, id: string, requestId: string, now: Date = new Date()) {
    await this.assertMayManage(auth, requestId);
    const f = await this.owned(auth, id, requestId);
    const templates = await this.templateMap(auth.tenant_id, requestId);
    const responses = await this.forms.responses(auth.tenant_id, f.id);
    return {
      form: this.view(auth, f, templates, now),
      responses: responses.map((r) => ({ id: r.id, envelope_id: r.envelope_id, state: r.state, envelope_status: r.envelope_status, created_at: r.created_at.toISOString() })),
    };
  }

  /** R-2 — settings only (name, limit, expiry, duplicate window). Presets: close and publish again. */
  async update(auth: AuthContextType, id: string, body: Record<string, unknown> | undefined, requestId: string, now: Date = new Date()): Promise<SignFormView> {
    await this.assertMayManage(auth, requestId);
    const f = await this.owned(auth, id, requestId);
    if (f.status === 'CLOSED') throw new AramoError('INVALID_REQUEST', 'This form is closed', 409, { requestId, details: { reason: 'form_closed' } });
    const b = body ?? {};
    const name = text(b['name'], 'name', FORM_NAME_MAX, requestId, false);
    const max_responses = intIn(b['max_responses'], 'max_responses', 1, FORM_MAX_RESPONSES_CAP, undefined, requestId);
    const duplicate_window_days = intIn(b['duplicate_window_days'], 'duplicate_window_days', 0, FORM_DUPLICATE_WINDOW_MAX_DAYS, undefined, requestId);
    const valid_until = dateOrNull(b['valid_until'], 'valid_until', requestId);
    if (valid_until !== undefined && valid_until !== null && valid_until.getTime() <= now.getTime()) throw bad(requestId, 'valid_until must be in the future', { field: 'valid_until', reason: 'valid_until_past' });
    const row = await this.forms.updateSettings(auth.tenant_id, f.id, {
      ...(name !== undefined ? { name } : {}),
      ...(max_responses !== undefined ? { max_responses } : {}),
      ...(duplicate_window_days !== undefined ? { duplicate_window_days } : {}),
      ...(valid_until !== undefined ? { valid_until } : {}),
    });
    return this.view(auth, row, await this.templateMap(auth.tenant_id, requestId), now);
  }

  async pause(auth: AuthContextType, id: string, requestId: string): Promise<SignFormView> {
    await this.assertMayManage(auth, requestId);
    const f = await this.owned(auth, id, requestId);
    if (f.status === 'CLOSED') throw new AramoError('INVALID_REQUEST', 'This form is closed', 409, { requestId, details: { reason: 'form_closed' } });
    await this.forms.setStatus(auth.tenant_id, f.id, 'PAUSED', 'manual');
    return this.reread(auth, f.id, requestId);
  }

  /** Resume: only on the version it was published on (a newer one needs Update form first, R-5). */
  async resume(auth: AuthContextType, id: string, requestId: string): Promise<SignFormView> {
    await this.assertMayManage(auth, requestId);
    const f = await this.owned(auth, id, requestId);
    if (f.status === 'CLOSED') throw new AramoError('INVALID_REQUEST', 'This form is closed', 409, { requestId, details: { reason: 'form_closed' } });
    const t = (await this.templateMap(auth.tenant_id, requestId)).get(f.template_ref);
    if (t === undefined) throw new AramoError('TEMPLATE_NOT_FOUND', 'The form’s template is no longer available', 409, { requestId, details: { reason: 'form_template_unavailable' } });
    if (t.version_id !== f.template_version_ref) throw new AramoError('TEMPLATE_VERSION_NOT_ACTIVE', 'The template has a newer version. Update the form first.', 409, { requestId, details: { reason: 'form_template_changed' } });
    await this.forms.setStatus(auth.tenant_id, f.id, 'ACTIVE', null);
    return this.reread(auth, f.id, requestId);
  }

  async close(auth: AuthContextType, id: string, requestId: string): Promise<SignFormView> {
    await this.assertMayManage(auth, requestId);
    const f = await this.owned(auth, id, requestId);
    await this.forms.setStatus(auth.tenant_id, f.id, 'CLOSED', null);
    return this.reread(auth, f.id, requestId);
  }

  /** A new link: the old one stops working at once. */
  async newLink(auth: AuthContextType, id: string, requestId: string): Promise<SignFormView> {
    await this.assertMayManage(auth, requestId);
    const f = await this.owned(auth, id, requestId);
    if (f.status === 'CLOSED') throw new AramoError('INVALID_REQUEST', 'This form is closed', 409, { requestId, details: { reason: 'form_closed' } });
    const secret = linkSecret();
    if (secret === null) throw new AramoError('ESIGN_FEATURE_NOT_AVAILABLE', 'Forms are not available right now', 503, { requestId, details: { reason: 'form_link_unconfigured' } });
    const nonce = generateFormLinkNonce();
    await this.forms.replaceLink(auth.tenant_id, f.id, nonce, hashFormLinkToken(formLinkToken(secret, f.id, nonce)));
    return this.reread(auth, f.id, requestId);
  }

  /** R-5 — re-pin to the template's current version after the eligibility rules pass again. */
  async updateVersion(auth: AuthContextType, id: string, requestId: string): Promise<SignFormView> {
    await this.assertMayManage(auth, requestId);
    const f = await this.owned(auth, id, requestId);
    if (f.status === 'CLOSED') throw new AramoError('INVALID_REQUEST', 'This form is closed', 409, { requestId, details: { reason: 'form_closed' } });
    const { item, facts } = await this.templateFacts(auth, f.template_ref, f.preset_values, requestId);
    const issue = formPublishIssue(facts, { presets: f.preset_recipients, cc: f.preset_cc, values: f.preset_values });
    if (issue !== null) throw notEligible(issue.reason, requestId, issue.detail);
    if (respondentRoleOf(facts.roles)?.role_key !== f.respondent_role_key) throw notEligible('preset_unknown_role', requestId, f.respondent_role_key);
    await this.forms.repin(auth.tenant_id, f.id, item.version_id);
    if (f.status === 'PAUSED' && f.pause_reason === 'template_changed') await this.forms.setStatus(auth.tenant_id, f.id, 'ACTIVE', null);
    return this.reread(auth, f.id, requestId);
  }

  private async reread(auth: AuthContextType, id: string, requestId: string): Promise<SignFormView> {
    const f = (await this.forms.get(auth.tenant_id, id)) as SignFormRow;
    return this.view(auth, f, await this.templateMap(auth.tenant_id, requestId), new Date());
  }

  // ── Public side (signed out, R-3) ──────────────────────────────────────────

  private async byToken(token: unknown, requestId: string): Promise<SignFormRow> {
    if (!isFormLinkToken(token)) throw notFound(requestId);
    const f = await this.forms.findByLinkHash(hashFormLinkToken(token));
    if (f === null || f.status === 'CLOSED') throw notFound(requestId);
    return f;
  }

  /** The refusal for this form now: the switch off reads as paused (R-4). */
  private refusalNow(f: SignFormRow, now: Date): FormRefusal | null {
    if (!this.gate.isAvailable(SIGN_FORMS_FEATURE)) return 'paused';
    return formRefusal(f, now);
  }

  async publicView(token: unknown, requestId: string, now: Date = new Date()): Promise<PublicFormView> {
    const f = await this.byToken(token, requestId);
    const r = this.refusalNow(f, now);
    return {
      form_name: f.name,
      account_name: await this.context.publicAccountName(f.tenant_id, f.owner_user_id, requestId).catch(() => 'Aramo Sign'),
      state: r === null ? 'open' : r === 'not_found' ? 'paused' : r,
      robot_check: true,
    };
  }

  private budgetOrRefuse(key: string, requestId: string, now: Date): void {
    if (!this.budget.allow(key, now.getTime())) {
      throw new AramoError('INVALID_REQUEST', 'Too many attempts. Try again later.', 429, { requestId, details: { reason: 'form_rate_limited' } });
    }
  }

  /** R-3 step 2 — the robot check, the limits, then a code to the respondent's email. */
  async start(token: unknown, body: Record<string, unknown> | undefined, ip: string | null, requestId: string, now: Date = new Date()) {
    this.budgetOrRefuse(`start:${ip ?? 'unknown'}`, requestId, now);
    const f = await this.byToken(token, requestId);
    const refusal = this.refusalNow(f, now);
    if (refusal !== null) throw publicRefusal(refusal, requestId);
    const b = body ?? {};
    const name = text(b['name'], 'name', NAME_MAX, requestId) as string;
    const address = email(b['email'], 'email', requestId);
    // F-D4 — the robot check (fail closed: an unavailable check refuses).
    const robot = await this.robot.verify(typeof b['robot_token'] === 'string' ? b['robot_token'] : null, ip ?? '');
    if (robot.verdict !== 'pass') {
      throw new AramoError('INVALID_REQUEST', robot.verdict === 'unavailable' ? 'We could not check this request. Try again in a moment.' : 'Please complete the check and try again.', robot.verdict === 'unavailable' ? 503 : 400, {
        requestId,
        details: { reason: robot.verdict === 'unavailable' ? 'robot_check_unavailable' : 'robot_check_failed' },
      });
    }
    if (formEmailClash(address, f.preset_recipients, f.preset_cc)) {
      throw new AramoError('INVALID_REQUEST', 'This email is already on this form as another person. Use a different email.', 409, { requestId, details: { reason: 'form_email_in_use' } });
    }
    const email_hash = formEmailHash(f.id, address);
    if (withinDuplicateWindow(await this.forms.lastResponseAt(f.id, email_hash), f.duplicate_window_days, now)) {
      throw new AramoError('INVALID_REQUEST', 'You already responded to this form recently.', 409, { requestId, details: { reason: 'form_duplicate_response' } });
    }
    // R-7 — the per-email rules (60 s gap, 5 a day) and the per-form hourly cap.
    const history = await this.forms.codeHistory(f.id, email_hash, new Date(now.getTime() - 86_400_000));
    const last = history[0]?.created_at ?? null;
    if (!mayResendPersonalOtp({ last_sent_at: last, sends_last_24h: history.length, now })) {
      const cooldown = last !== null && history.length < PERSONAL_OTP_MAX_SENDS_PER_DAY;
      const retryAt = cooldown && last !== null ? new Date(last.getTime() + PERSONAL_OTP_RESEND_GAP_MS) : null;
      throw new AramoError('INVALID_REQUEST', 'Please wait before asking for another code', 429, {
        requestId,
        details: { reason: retryAt !== null ? 'otp_resend_cooldown' : 'otp_daily_limit', ...(retryAt !== null ? { retry_after_seconds: Math.max(1, Math.ceil((retryAt.getTime() - now.getTime()) / 1000)) } : {}) },
      });
    }
    if ((await this.forms.codesSentForFormSince(f.id, new Date(now.getTime() - 3_600_000))) >= FORM_CODES_PER_FORM_PER_HOUR) {
      throw new AramoError('INVALID_REQUEST', 'This form is busy. Try again later.', 429, { requestId, details: { reason: 'form_code_limit' } });
    }
    if (this.notifier === undefined) throw new AramoError('ESIGN_SEND_UNAVAILABLE', 'The code could not be sent to your email', 503, { requestId, details: { reason: 'mailer_unavailable' } });
    const id = randomUUID();
    const code = generatePersonalOtp();
    const expires_at = new Date(now.getTime() + PERSONAL_OTP_TTL_MS);
    await this.forms.createChallenge({ id, tenant_id: f.tenant_id, form_id: f.id, email_hash, code_hash: hashPersonalOtp(id, 'email', code), expires_at, now });
    let delivered = false;
    try {
      delivered = (await this.notifier.notify({ kind: 'FORM_EMAIL_CODE', to_email: address, to_name: name, envelope_subject: f.name, tenant_id: f.tenant_id, one_time_code: code, code_ttl_minutes: Math.round(PERSONAL_OTP_TTL_MS / 60_000) })).delivered;
    } catch (e) {
      this.logger.warn(`FORM_EMAIL_CODE delivery failed — form ${f.id}: ${(e as Error).message}`);
    }
    if (!delivered) {
      await this.forms.withdrawChallenge(id);
      throw new AramoError('ESIGN_SEND_UNAVAILABLE', 'The code could not be sent to your email', 503, { requestId, details: { reason: 'code_not_delivered' } });
    }
    return { sent: true as const, expires_at: expires_at.toISOString(), resend_after_seconds: Math.round(PERSONAL_OTP_RESEND_GAP_MS / 1000) };
  }

  /**
   * R-3 step 3 — the code; then (only then) the envelope: created and sent as the publisher, the
   * respondent bound to the first signing role and invited by no email; then the respondent's FORM
   * session. Anything that stops the envelope leaves nothing behind (the draft is deleted, the slot
   * released).
   */
  async verify(token: unknown, body: Record<string, unknown> | undefined, ip: string | null, requestId: string, now: Date = new Date()) {
    this.budgetOrRefuse(`verify:${ip ?? 'unknown'}`, requestId, now);
    const f = await this.byToken(token, requestId);
    const refusal = this.refusalNow(f, now);
    if (refusal !== null) throw publicRefusal(refusal, requestId);
    const b = body ?? {};
    const name = text(b['name'], 'name', NAME_MAX, requestId) as string;
    const address = email(b['email'], 'email', requestId);
    const email_hash = formEmailHash(f.id, address);

    // 1. The code (the same rules as a signer's email code).
    const challenge = await this.forms.activeChallenge(f.id, email_hash);
    if (challenge === null) throw bad(requestId, 'Ask for a code first', { reason: 'otp_not_requested' });
    const check = checkPersonalOtp({ hash: challenge.code_hash, expires_at: challenge.expires_at, attempts: challenge.attempts }, challenge.id, 'email', b['code'], now);
    const retry = () => new AramoError('VALIDATION_ERROR', 'Please try again', 409, { requestId, details: { reason: 'otp_retry' } });
    if (check === 'expired' || check === 'none' || check === 'exhausted') {
      await this.forms.recordAttempt({ id: challenge.id, expected_attempts: challenge.attempts, outcome: check === 'exhausted' ? 'LOCKED' : 'EXPIRED', now });
      throw bad(requestId, 'This code has expired. Ask for a new one.', { reason: 'otp_expired' });
    }
    if (check !== 'ok') {
      const lastTry = challenge.attempts + 1 >= PERSONAL_OTP_MAX_ATTEMPTS;
      if (!(await this.forms.recordAttempt({ id: challenge.id, expected_attempts: challenge.attempts, outcome: lastTry ? 'LOCKED' : 'MISMATCH', now }))) throw retry();
      throw bad(requestId, lastTry ? 'Too many wrong codes. Ask for a new one.' : 'That code is not right', { reason: lastTry ? 'otp_locked' : 'otp_mismatch', attempts_left: Math.max(0, PERSONAL_OTP_MAX_ATTEMPTS - challenge.attempts - 1) });
    }
    if (!(await this.forms.recordAttempt({ id: challenge.id, expected_attempts: challenge.attempts, outcome: 'VERIFIED', now }))) throw retry();

    // 2. The duplicate window again (a second tab could have finished meanwhile).
    if (withinDuplicateWindow(await this.forms.lastResponseAt(f.id, email_hash), f.duplicate_window_days, now)) {
      throw new AramoError('INVALID_REQUEST', 'You already responded to this form recently.', 409, { requestId, details: { reason: 'form_duplicate_response' } });
    }

    // 3. The publisher may still send (R-4): their CURRENT scopes, fail closed.
    const publisher = await this.publisherContext(f, now);
    if (publisher === null) {
      await this.autoPause(f, 'owner_unavailable', requestId, now);
      throw publicRefusal('paused', requestId);
    }

    // 4. The pinned version is still the approved one (R-5).
    const current = (await this.templateMap(f.tenant_id, requestId)).get(f.template_ref);
    if (current === undefined || current.version_id !== f.template_version_ref) {
      await this.autoPause(f, current === undefined ? 'owner_unavailable' : 'template_changed', requestId, now);
      throw publicRefusal('paused', requestId);
    }

    // 5. One response slot (limit, expiry and status re-checked under the row's condition).
    if (!(await this.forms.takeSlot(f.tenant_id, f.id, now))) {
      const again = await this.forms.get(f.tenant_id, f.id);
      throw publicRefusal((again !== null ? formRefusal(again, now) : null) ?? 'limit_reached', requestId);
    }

    // 6. The envelope, as the publisher; then the send (no invitation email to the respondent).
    let envelope_id: string | null = null;
    let sent = false;
    try {
      const created = await this.templates.createEnvelope(
        publisher,
        {
          template_id: f.template_ref,
          values: f.preset_values,
          recipients: [{ role_key: f.respondent_role_key, name, email: address }, ...f.preset_recipients],
          ...(f.preset_cc.length > 0 ? { cc: f.preset_cc } : {}),
          routing_mode: f.routing_mode,
        },
        requestId,
      );
      envelope_id = created.envelope.id;
      if (created.template.version_id !== f.template_version_ref) {
        await this.autoPause(f, 'template_changed', requestId, now);
        throw publicRefusal('paused', requestId);
      }
      const respondent = created.envelope.recipients.find((r: { email: string | null; signing_order: number }) => r.signing_order === 1 && (r.email ?? '').toLowerCase() === address.toLowerCase());
      if (respondent === undefined) throw new AramoError('ESIGN_SEND_UNAVAILABLE', 'This form could not be started. Try again later.', 503, { requestId, details: { reason: 'form_respondent_unbound' } });
      await this.envelopes.send(publisher, envelope_id, {}, requestId, { ip, no_invitation_for: respondent.id });
      sent = true;
      await this.forms.createResponse({ tenant_id: f.tenant_id, form_id: f.id, email_hash, envelope_id });
      if (this.engine === undefined) throw new AramoError('ESIGN_FEATURE_NOT_AVAILABLE', 'Signing sessions are not available', 503, { requestId, details: { reason: 'signing_engine_unavailable' } });
      const s = await this.engine.issueFormSession(f.tenant_id, envelope_id, respondent.id, f.id, now);
      return { token: s.raw_token, expires_at: s.expires_at.toISOString(), signer_id: s.signer_id };
    } catch (e) {
      // Not sent: nothing is left behind (the draft goes, the slot comes back). Sent: the envelope
      // stands (it was counted) and the respondent can ask the publisher; the error is logged.
      if (!sent) {
        if (envelope_id !== null) await this.envelopes.deleteDraft(publisher, envelope_id, requestId).catch(() => undefined);
        await this.forms.releaseSlot(f.tenant_id, f.id);
      } else {
        this.logger.warn(`form response sent but not opened — form ${f.id} envelope ${envelope_id}: ${(e as Error).message}`);
      }
      throw await this.publicError(f, e, requestId, now);
    }
  }

  /** What a failed response tells the respondent: the publisher's problems read as "not accepting". */
  private async publicError(f: SignFormRow, e: unknown, requestId: string, now: Date): Promise<AramoError> {
    if (!(e instanceof AramoError)) {
      this.logger.warn(`form response failed — form ${f.id}: ${(e as Error).message}`);
      return new AramoError('ESIGN_SEND_UNAVAILABLE', 'This form could not be started. Try again later.', 503, { requestId, details: { reason: 'form_unavailable' } });
    }
    const reason = (e.context.details as { reason?: unknown } | undefined)?.reason;
    if (e.code === 'ESIGN_ALLOWANCE_EXHAUSTED') {
      await this.autoPause(f, 'allowance_exhausted', requestId, now);
      return publicRefusal('paused', requestId);
    }
    if (typeof reason === 'string' && reason.startsWith('form_')) return e; // already public
    if (e.code === 'ESIGN_NOT_SUBSCRIBED' || e.code === 'INSUFFICIENT_PERMISSIONS' || e.code === 'ESIGN_FEATURE_NOT_AVAILABLE') {
      await this.autoPause(f, 'owner_unavailable', requestId, now);
      return publicRefusal('paused', requestId);
    }
    if (e.code === 'TEMPLATE_VERSION_NOT_ACTIVE' || e.code === 'TEMPLATE_NOT_FOUND') {
      await this.autoPause(f, 'template_changed', requestId, now);
      return publicRefusal('paused', requestId);
    }
    // The Personal risk gate and any other send refusal: not accepting now, nothing revealed.
    this.logger.warn(`form response refused — form ${f.id}: ${e.code} ${typeof reason === 'string' ? reason : ''}`);
    return new AramoError('ESIGN_SEND_UNAVAILABLE', 'This form could not be started. Try again later.', 503, { requestId, details: { reason: 'form_unavailable' } });
  }

  /** R-4 — the publisher's context, from their CURRENT authorization (null = may not send now). */
  private async publisherContext(f: SignFormRow, now: Date): Promise<AuthContextType | null> {
    let scopes: string[] = [];
    try {
      const r = await this.authorization.resolveCurrent({ tenant_id: f.tenant_id, principal_id: f.owner_user_id, consumer_type: 'sign', actor_kind: 'user' });
      scopes = r.status === 'ok' ? r.scopes : [];
    } catch {
      scopes = [];
    }
    const needed = [ESIGN_CREATE_SCOPE, ESIGN_SEND_SCOPE, DOCUMENT_TEMPLATE_READ_SCOPE];
    if (!needed.every((s) => scopes.includes(s))) return null;
    const iat = Math.floor(now.getTime() / 1000);
    return { sub: f.owner_user_id, consumer_type: 'sign', actor_kind: 'user', tenant_id: f.tenant_id, scopes, iat, exp: iat + 300 } as AuthContextType;
  }

  private async autoPause(f: SignFormRow, reason: 'owner_unavailable' | 'template_changed' | 'allowance_exhausted', requestId: string, now: Date): Promise<void> {
    const tell = await this.forms.autoPause(f.tenant_id, f.id, reason, now);
    if (!tell || this.notifier === undefined) return;
    const to = await this.context.activeUserEmail(f.tenant_id, f.owner_user_id, requestId);
    if (to === null) return;
    const base = signBaseUrl();
    try {
      await this.notifier.notify({
        kind: 'FORM_PAUSED',
        audience: 'SENDER',
        to_email: to.email,
        to_name: to.name,
        envelope_subject: f.name,
        tenant_id: f.tenant_id,
        form_pause_reason: reason,
        ...(base !== null ? { console_url: `${base}/forms/${f.id}` } : {}),
      });
    } catch (e) {
      this.logger.warn(`FORM_PAUSED notice failed — form ${f.id}: ${(e as Error).message}`);
    }
  }

  /** R-7 — housekeeping (the hourly sweep): settle responses, drop stale code rows. */
  async sweep(now: Date = new Date()): Promise<{ settled: number; deleted: number }> {
    const settled = await this.forms.settleResponses(now);
    const deleted = await this.forms.deleteStaleChallenges(new Date(now.getTime() - FORM_RESPONSE_UNSENT_RETENTION_MS));
    return { settled, deleted };
  }

  /** R-4 — "via form" for the sender lists. */
  async formsOfEnvelopes(tenant_id: string, envelope_ids: readonly string[]): Promise<Map<string, { form_id: string; name: string }>> {
    return this.forms.formsOfEnvelopes(tenant_id, envelope_ids);
  }
}

/** The key the link token is derived from (FORMS-1-DV-3): the Sign service-to-service secret. */
export function linkSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  const s = env['SIGN_WEBHOOK_SIGNING_SECRET']?.trim();
  return s === undefined || s.length === 0 ? null : s;
}

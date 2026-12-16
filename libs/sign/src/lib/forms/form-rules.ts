import { createHash, createHmac, randomBytes } from 'node:crypto';

// Aramo-Sign-Forms-1-Directive-v1_0-LOCKED (b4154667) — the Forms rules, in ONE place (pure: no I/O).
// sign-service (publishing + the public flow) and the tests call these; no screen re-implements them.

export const FORM_STATUSES = ['ACTIVE', 'PAUSED', 'CLOSED'] as const;
export type FormStatus = (typeof FORM_STATUSES)[number];

// R-4 / R-5 / R-6 — why a form stopped accepting responses by itself; `manual` = the publisher.
export const FORM_PAUSE_REASONS = ['manual', 'owner_unavailable', 'template_changed', 'allowance_exhausted'] as const;
export type FormPauseReason = (typeof FORM_PAUSE_REASONS)[number];

// R-7 / F-D5 — the response limit is required: default 100, at most 10 000.
export const FORM_MAX_RESPONSES_DEFAULT = 100;
export const FORM_MAX_RESPONSES_CAP = 10_000;
// R-7 — the duplicate window: default 7 days, 0 (off) to 90.
export const FORM_DUPLICATE_WINDOW_DEFAULT_DAYS = 7;
export const FORM_DUPLICATE_WINDOW_MAX_DAYS = 90;
// R-3 — the respondent's signing session (as HOSTED / SELF: 30 minutes).
export const FORM_SESSION_TTL_MS = 30 * 60 * 1000;
// R-7 — a response that never reached signing is abandoned after 30 minutes; its row (which holds
// no personal data) is deleted after 30 days.
export const FORM_RESPONSE_ABANDON_MS = 30 * 60 * 1000;
export const FORM_RESPONSE_UNSENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
// R-7 — server-side send limits on the pre-envelope code, besides the per-email rules: at most this
// many codes per form per hour (all emails together).
export const FORM_CODES_PER_FORM_PER_HOUR = 60;
export const FORM_NAME_MAX = 200;
export const FORM_LINK_TOKEN_BYTES = 32;
export const FORM_SESSION_ISSUED_EVENT = 'FORM_SESSION_ISSUED';

// ── The public link ───────────────────────────────────────────────────────────

/**
 * The public link token (FORMS-1-DV-3): HMAC-SHA256(secret, "sign-form-link:" + form id + ":" +
 * nonce), base64url (43 characters). Recomputed whenever the publisher copies the link; never
 * stored. A new nonce ("new link") makes the old link stop working at once.
 */
export function formLinkToken(secret: string, form_id: string, nonce: string): string {
  return createHmac('sha256', secret).update(`sign-form-link:${form_id}:${nonce}`, 'utf8').digest('base64url');
}

/** A fresh nonce (32 random bytes, base64url). */
export function generateFormLinkNonce(): string {
  return randomBytes(FORM_LINK_TOKEN_BYTES).toString('base64url');
}

/** What is stored and looked up: the sha256 (hex) of the link token. */
export function hashFormLinkToken(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

/** A token as it can appear in /f/:token (43 base64url characters for 32 bytes). */
export function isFormLinkToken(raw: unknown): raw is string {
  return typeof raw === 'string' && /^[A-Za-z0-9_-]{43}$/.test(raw);
}

export function normalizeFormEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** The respondent's email is never stored: only this hash, bound to the form. */
export function formEmailHash(form_id: string, email: string): string {
  return createHash('sha256').update(`sign-form:${form_id}:${normalizeFormEmail(email)}`, 'utf8').digest('hex');
}

// ── Whether a form accepts a response now (R-3, R-7) ──────────────────────────

export interface FormAcceptanceFacts {
  status: FormStatus;
  max_responses: number;
  responses_used: number;
  valid_until: Date | null;
}

/** null = open; else what the public page says. CLOSED reads as not found (nothing is revealed). */
export type FormRefusal = 'not_found' | 'paused' | 'expired' | 'limit_reached';

export function formRefusal(f: FormAcceptanceFacts, now: Date): FormRefusal | null {
  if (f.status === 'CLOSED') return 'not_found';
  if (f.status === 'PAUSED') return 'paused';
  if (f.valid_until !== null && f.valid_until.getTime() <= now.getTime()) return 'expired';
  if (f.responses_used >= f.max_responses) return 'limit_reached';
  return null;
}

/** The status the sender list shows (R-8): active, paused, expired, limit reached, closed. */
export type FormDisplayStatus = 'ACTIVE' | 'PAUSED' | 'EXPIRED' | 'LIMIT_REACHED' | 'CLOSED';

export function formDisplayStatus(f: FormAcceptanceFacts, now: Date): FormDisplayStatus {
  const r = formRefusal(f, now);
  if (r === null) return 'ACTIVE';
  if (r === 'not_found') return 'CLOSED';
  if (r === 'paused') return 'PAUSED';
  return r === 'expired' ? 'EXPIRED' : 'LIMIT_REACHED';
}

/** R-7 — the duplicate window: the same email may not respond again within N days (0 = off). */
export function withinDuplicateWindow(last_response_at: Date | null, window_days: number, now: Date): boolean {
  if (window_days <= 0 || last_response_at === null) return false;
  return now.getTime() - last_response_at.getTime() < window_days * 24 * 60 * 60 * 1000;
}

// ── Which templates can be published (R-2) ────────────────────────────────────

export interface FormTemplateRole {
  role_key: string;
  label: string;
  kind: 'SIGNER' | 'CC';
  order: number;
}

export interface FormTemplateFacts {
  roles: readonly FormTemplateRole[] | null; // null = the template has no signing roles
  // Per SIGNER role: how many fields it receives (signature blocks + placed fields).
  fields_per_role: Readonly<Record<string, number>>;
  // Field keys of fields the SENDER fills (FORMS-1-DV-2: refused in v1).
  sender_filled_keys: readonly string[];
  // Template variables the sender supplies (source SENDER) that have no organization value.
  sender_variable_keys: readonly string[];
}

export interface FormPresetRole {
  role_key: string;
  name: string;
  email: string;
}

export interface FormPublishInput {
  presets: readonly FormPresetRole[]; // every SIGNER role except the respondent's
  cc: readonly FormPresetRole[]; // CC roles (optional each)
  values: Readonly<Record<string, string>>;
}

export type FormIneligibleReason =
  | 'template_has_no_roles'
  | 'no_signer_role'
  | 'respondent_role_has_no_field'
  | 'signer_role_has_no_field'
  | 'sender_filled_fields'
  | 'preset_missing'
  | 'preset_unknown_role'
  | 'preset_for_respondent'
  | 'value_missing';

/** The respondent role: the first SIGNER role by order (R-2), or null. */
export function respondentRoleOf(roles: readonly FormTemplateRole[] | null): FormTemplateRole | null {
  if (roles === null) return null;
  return [...roles].filter((r) => r.kind === 'SIGNER').sort((a, b) => a.order - b.order)[0] ?? null;
}

/**
 * Whether the template itself can become a form (shown greyed out with the reason when not).
 * The publisher's presets are checked separately by {@link formPublishIssue}.
 */
export function formTemplateIssue(t: FormTemplateFacts): FormIneligibleReason | null {
  if (t.roles === null || t.roles.length === 0) return 'template_has_no_roles';
  const respondent = respondentRoleOf(t.roles);
  if (respondent === null) return 'no_signer_role';
  if ((t.fields_per_role[respondent.role_key] ?? 0) === 0) return 'respondent_role_has_no_field';
  for (const r of t.roles) if (r.kind === 'SIGNER' && (t.fields_per_role[r.role_key] ?? 0) === 0) return 'signer_role_has_no_field';
  if (t.sender_filled_keys.length > 0) return 'sender_filled_fields';
  return null;
}

/** The template plus the publisher's presets: every other SIGNER role bound, every sender value given. */
export function formPublishIssue(t: FormTemplateFacts, input: FormPublishInput): { reason: FormIneligibleReason; detail?: string } | null {
  const own = formTemplateIssue(t);
  if (own !== null) return { reason: own };
  const roles = t.roles ?? [];
  const respondent = respondentRoleOf(roles) as FormTemplateRole;
  const byKey = new Map(roles.map((r) => [r.role_key, r]));
  for (const p of input.presets) {
    if (p.role_key === respondent.role_key) return { reason: 'preset_for_respondent', detail: p.role_key };
    const role = byKey.get(p.role_key);
    if (role === undefined || role.kind !== 'SIGNER') return { reason: 'preset_unknown_role', detail: p.role_key };
  }
  for (const c of input.cc) {
    const role = byKey.get(c.role_key);
    if (role === undefined || role.kind !== 'CC') return { reason: 'preset_unknown_role', detail: c.role_key };
  }
  const bound = new Set(input.presets.map((p) => p.role_key));
  for (const r of roles) {
    if (r.kind === 'SIGNER' && r.role_key !== respondent.role_key && !bound.has(r.role_key)) return { reason: 'preset_missing', detail: r.role_key };
  }
  for (const k of t.sender_variable_keys) {
    const v = input.values[k];
    if (v === undefined || v.trim().length === 0) return { reason: 'value_missing', detail: k };
  }
  return null;
}

/** What the respondent and the people they share the envelope with may not repeat (R-2). */
export function formEmailClash(respondent_email: string, presets: readonly FormPresetRole[], cc: readonly FormPresetRole[]): boolean {
  const me = normalizeFormEmail(respondent_email);
  return [...presets, ...cc].some((p) => normalizeFormEmail(p.email) === me);
}

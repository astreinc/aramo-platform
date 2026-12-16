import { ApiError, apiClient } from '@aramo/fe-foundation';

import { errorMessage } from './api';

// Aramo-Sign-Forms-1-Directive-v1_0-LOCKED R-8 — typed client for the publisher's form routes
// (/v1/sign/sender/forms). The server decides availability (sign.forms), the plan, the template's
// eligibility and every rule; this module only carries requests.

const BASE = '/v1/sign/sender/forms';
const enc = encodeURIComponent;

export interface FormRole {
  role_key: string;
  label: string;
  kind: 'SIGNER' | 'CC';
  order: number;
}

export interface FormTemplateChoice {
  template_id: string;
  name: string;
  template_kind: string;
  roles: FormRole[];
  respondent_role_key: string | null;
  sender_variables: { key: string; label: string }[];
  eligible: boolean;
  reason: string | null;
  reason_text: string | null;
}

export interface FormPreset {
  role_key: string;
  name: string;
  email: string;
}

export type FormStatus = 'ACTIVE' | 'PAUSED' | 'EXPIRED' | 'LIMIT_REACHED' | 'CLOSED';
export type FormPauseReason = 'manual' | 'owner_unavailable' | 'template_changed' | 'allowance_exhausted' | null;

export interface SignForm {
  id: string;
  name: string;
  template_id: string;
  template_name: string | null;
  template_version_id: string;
  newer_template_version: boolean;
  respondent_role_key: string;
  recipients: FormPreset[];
  cc: FormPreset[];
  values: Record<string, string>;
  routing_mode: 'PARALLEL' | 'SEQUENTIAL';
  max_responses: number;
  responses_used: number;
  valid_until: string | null;
  duplicate_window_days: number;
  status: FormStatus;
  pause_reason: FormPauseReason;
  link_url: string | null;
  owner_user_id: string;
  mine: boolean;
  created_at: string;
  updated_at: string;
}

export interface FormResponseRow {
  id: string;
  envelope_id: string | null;
  state: 'VERIFYING' | 'SIGNING' | 'DONE' | 'ABANDONED';
  envelope_status: string | null;
  created_at: string;
}

export interface FormCreateInput {
  name: string;
  template_id: string;
  recipients: FormPreset[];
  cc: FormPreset[];
  values: Record<string, string>;
  routing_mode: 'PARALLEL' | 'SEQUENTIAL';
  max_responses: number;
  valid_until: string | null;
  duplicate_window_days: number;
}

export type FormSettingsInput = Partial<Pick<FormCreateInput, 'name' | 'max_responses' | 'valid_until' | 'duplicate_window_days'>>;

export const formsApi = {
  list: () => apiClient.get<{ items: SignForm[] }>(BASE),
  templates: () => apiClient.get<{ items: FormTemplateChoice[] }>(`${BASE}/templates`),
  create: (body: FormCreateInput) => apiClient.post<SignForm>(BASE, body),
  get: (id: string) => apiClient.get<{ form: SignForm; responses: FormResponseRow[] }>(`${BASE}/${enc(id)}`),
  update: (id: string, body: FormSettingsInput) => apiClient.patch<SignForm>(`${BASE}/${enc(id)}`, body),
  pause: (id: string) => apiClient.post<SignForm>(`${BASE}/${enc(id)}/pause`, {}),
  resume: (id: string) => apiClient.post<SignForm>(`${BASE}/${enc(id)}/resume`, {}),
  close: (id: string) => apiClient.post<SignForm>(`${BASE}/${enc(id)}/close`, {}),
  newLink: (id: string) => apiClient.post<SignForm>(`${BASE}/${enc(id)}/new-link`, {}),
  updateVersion: (id: string) => apiClient.post<SignForm>(`${BASE}/${enc(id)}/update-version`, {}),
};

/** The words for a refused form request: the server's own message for a refusal it explains. */
export function formsErrorMessage(e: unknown): string {
  if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.code !== 'ESIGN_ALLOWANCE_EXHAUSTED' && e.message.trim() !== '' && !e.message.startsWith('Request failed')) return e.message;
  return errorMessage(e);
}

export const FORM_STATUS_LABEL: Record<FormStatus, string> = {
  ACTIVE: 'Accepting responses',
  PAUSED: 'Paused',
  EXPIRED: 'Expired',
  LIMIT_REACHED: 'Limit reached',
  CLOSED: 'Closed',
};

export const PAUSE_REASON_TEXT: Record<Exclude<FormPauseReason, null>, string> = {
  manual: 'You paused this form.',
  owner_unavailable: 'Paused because the person who published it can no longer send envelopes.',
  template_changed: 'Paused because its template changed. Review the new version, then update the form to it.',
  allowance_exhausted: 'Paused because the account has no envelopes left this period.',
};

import { apiClient } from '@aramo/fe-foundation';
import type { ConnectedAppView } from '@aramo/sign-client';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-2, R-4, R-10, R-11 — the web's calls for
// the consent page, Connected apps and the integration administration. The server decides
// everything; these only carry requests and show results.

const enc = encodeURIComponent;
const ADMIN = '/v1/sign/sender/integrations';

export interface AuthorizeDescription {
  application: { name: string; publisher: string | null; description: string | null; kind: string };
  organization: { name: string };
  scopes: string[];
}

export interface IntegrationApplication {
  key: string;
  name: string;
  kind: string;
  requested_permissions: string[];
  modes: string[];
  private?: boolean;
  publisher?: string | null;
  description?: string | null;
}

export interface IntegrationInstallation {
  id: string;
  application: { key: string; name: string; kind: string; private?: boolean; redirect_uris?: string[] };
  status: string;
  granted_permissions: string[];
  modes: string[];
  integration_role: string | null;
  established: 'AUTOMATIC' | 'APPROVED';
  approved_at: string;
  revoked_at: string | null;
  credentials: { id: string; client_id: string; client_type?: string; created_at: string; last_used_at: string | null }[];
}

export interface IntegrationsOverview {
  applications: IntegrationApplication[];
  installations: IntegrationInstallation[];
}

export interface WebhookView {
  id: string;
  target_url: string;
  event_types: string[];
  status: string;
  created_at: string;
  secret_rotated_at: string | null;
  payload_version?: string;
  disabled_reason?: string | null;
}

export interface WebhookDelivery {
  id: string;
  event_id: string;
  event_type: string;
  envelope_id: string;
  status: 'PENDING' | 'DELIVERED' | 'DEAD' | string;
  attempt_count: number;
  last_attempt_at: string | null;
  last_error_code: string | null;
  delivered_at: string | null;
  created_at: string;
}

export interface PrivateAppInput {
  name: string;
  redirect_uris: string[];
  client_type: 'CONFIDENTIAL' | 'PUBLIC';
  granted_permissions: string[];
  modes: ('USER' | 'APPLICATION')[];
  integration_role?: 'sign_admin' | 'sign_sender' | 'sign_viewer';
}

export const oauthApi = {
  describe: (query: string) => apiClient.get<AuthorizeDescription>(`/v1/sign/oauth/authorize?${query}`),
  decide: (params: Record<string, string>, decision: 'allow' | 'cancel') =>
    apiClient.post<{ redirect_to: string }>('/v1/sign/oauth/authorize', { ...params, decision }),
};

export const connectedAppsApi = {
  list: () => apiClient.get<{ items: ConnectedAppView[] }>('/v1/sign/me/connected-apps').then((r) => r.items ?? []),
  disconnect: (id: string) => apiClient.post<{ disconnected: boolean }>(`/v1/sign/me/connected-apps/${enc(id)}/disconnect`, {}),
};

export const integrationsApi = {
  overview: () => apiClient.get<IntegrationsOverview>(ADMIN),
  createPrivateApp: (input: PrivateAppInput) =>
    apiClient.post<{ installation: IntegrationInstallation; client_id: string; client_secret: string | null }>(`${ADMIN}/applications`, input),
  updatePrivateApp: (installation_id: string, input: { name?: string; redirect_uris?: string[] }) =>
    apiClient.patch<IntegrationInstallation>(`${ADMIN}/installations/${enc(installation_id)}/application`, input),
  install: (input: { application_key: string; granted_permissions: string[]; modes: string[] }) =>
    apiClient.post<IntegrationInstallation>(`${ADMIN}/installations`, input),
  revoke: (installation_id: string) => apiClient.post<IntegrationInstallation>(`${ADMIN}/installations/${enc(installation_id)}/revoke`, {}),
  newCredential: (installation_id: string) =>
    apiClient.post<{ id: string; client_id: string; client_secret: string; created_at: string }>(`${ADMIN}/installations/${enc(installation_id)}/credentials`, {}),
  revokeCredential: (installation_id: string, credential_id: string) =>
    apiClient.post<{ revoked: boolean }>(`${ADMIN}/installations/${enc(installation_id)}/credentials/${enc(credential_id)}/revoke`, {}),
  webhooks: (installation_id: string) =>
    apiClient.get<{ items: WebhookView[]; event_types: string[] }>(`${ADMIN}/installations/${enc(installation_id)}/webhooks`),
  createWebhook: (installation_id: string, input: { target_url: string; event_types: string[] }) =>
    apiClient.post<WebhookView & { signing_secret: string }>(`${ADMIN}/installations/${enc(installation_id)}/webhooks`, input),
  rotateWebhookSecret: (installation_id: string, webhook_id: string) =>
    apiClient.post<{ id: string; signing_secret: string }>(`${ADMIN}/installations/${enc(installation_id)}/webhooks/${enc(webhook_id)}/rotate-secret`, {}),
  setWebhook: (installation_id: string, webhook_id: string, on: boolean) =>
    apiClient.post<WebhookView>(`${ADMIN}/installations/${enc(installation_id)}/webhooks/${enc(webhook_id)}/${on ? 'enable' : 'disable'}`, {}),
  deliveries: (installation_id: string, webhook_id: string) =>
    apiClient.get<{ items: WebhookDelivery[] }>(`${ADMIN}/installations/${enc(installation_id)}/webhooks/${enc(webhook_id)}/deliveries`).then((r) => r.items ?? []),
  redeliver: (installation_id: string, webhook_id: string, delivery_id: string) =>
    apiClient.post<{ queued: boolean }>(`${ADMIN}/installations/${enc(installation_id)}/webhooks/${enc(webhook_id)}/deliveries/${enc(delivery_id)}/redeliver`, {}),
};

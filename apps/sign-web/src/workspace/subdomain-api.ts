import { apiClient } from '@aramo/fe-foundation';
import type { SubdomainReason } from '@aramo/tenant-address';

// SUBDOMAIN-1 (LOCKED) S-3 / S-6 — the organization's Aramo address, served by apps/ats-service
// and reached on the Sign host through the narrow nginx exception
// (/v1/tenant/subdomain only). Rides the workspace's `sign` session; the backend
// authorizes by tenant:admin:profile and lets only the owner set it.
// Hand-mirror of the libs/identity views (leaf consumer of the HTTP surface).

export const SUBDOMAIN_PATH = '/v1/tenant/subdomain';

export interface SubdomainStatusView {
  subdomain: string | null;
  host: string | null;
  suggestion: string | null;
  can_set: boolean;
  owner?: boolean;
}

export interface SubdomainAvailabilityView {
  subdomain: string;
  available: boolean;
  reason: SubdomainReason | null;
}

export const subdomainApi = {
  status: () => apiClient.get<SubdomainStatusView>(SUBDOMAIN_PATH),
  check: (subdomain: string) => apiClient.post<SubdomainAvailabilityView>(`${SUBDOMAIN_PATH}/check`, { subdomain }),
  set: (subdomain: string) => apiClient.post<SubdomainStatusView>(SUBDOMAIN_PATH, { subdomain }),
};

export type SubdomainApi = typeof subdomainApi;

import type { AuthContextType } from '@aramo/auth';
import { describe, expect, it, vi } from 'vitest';

import { IntegrationAdminService } from '../app/integrations/integration-admin.service.js';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-10 — an organization's own API
// applications, and the R-7 check on third-party webhooks.

const TENANT = '11111111-1111-7111-8111-111111111111';
const admin: AuthContextType = { sub: '22222222-2222-7222-8222-222222222222', consumer_type: 'sign', actor_kind: 'user', tenant_id: TENANT, scopes: ['sign:integration:manage'], iat: 0, exp: 0 };

function harness(opts: { app?: Record<string, unknown> | null } = {}) {
  const created: Record<string, unknown>[] = [];
  const creds: Record<string, unknown>[] = [];
  const repo = {
    createApplication: vi.fn(async (input: Record<string, unknown>) => {
      created.push(input);
      return { id: 'app-1', ...input };
    }),
    upsertInstallation: vi.fn(async () => ({ id: 'inst-1' })),
    createCredential: vi.fn(async (input: Record<string, unknown>) => {
      creds.push(input);
      return { id: 'cred-1', created_at: new Date(), ...input };
    }),
    listActiveApplications: vi.fn(async () => []),
    listInstallations: vi.fn(async () => [
      { id: 'inst-1', tenant_id: TENANT, application_id: 'app-1', status: 'ACTIVE', granted_permissions: [], modes: ['USER'], integration_role: null, role_assertion_enabled: false, first_party_auto: false, approved_at: new Date(), revoked_at: null, role_mappings: [], credentials: [], application: { key: 'org-x', name: 'Ours', kind: 'THIRD_PARTY', owner_tenant_id: TENANT, redirect_uris: ['https://ours.example.com/cb'] } },
    ]),
    findApplicationByKey: vi.fn(async () => opts.app ?? null),
  };
  const ctx = { tenantKind: vi.fn(async () => 'BUSINESS') };
  const gate = { assertThirdParty: vi.fn(async () => undefined) };
  const svc = new IntegrationAdminService(repo as never, ctx as never, {} as never, gate as never);
  return { svc, created, creds, repo };
}
const body = (over: Record<string, unknown> = {}) => ({ name: 'Our CRM', redirect_uris: ['https://crm.example.com/cb'], granted_permissions: ['sign:envelope:read', 'sign:envelope:create'], modes: ['USER'], ...over });
const reason = async (p: Promise<unknown>) => {
  try {
    await p;
    return undefined;
  } catch (e) {
    const err = e as { code?: string; context?: { details?: { reason?: string; field?: string } } };
    return err.context?.details?.reason ?? err.context?.details?.field ?? err.code;
  }
};

describe('private API applications (R-10)', () => {
  it('a confidential app: owned by the organization, installed, secret shown once', async () => {
    const { svc, created, creds } = harness();
    const out = await svc.createPrivateApplication(admin, body(), 'r');
    expect(created[0]).toMatchObject({ kind: 'THIRD_PARTY', owner_tenant_id: TENANT, redirect_uris: ['https://crm.example.com/cb'], requested_permissions: ['sign:envelope:read', 'sign:envelope:create'] });
    expect(String(created[0]?.['key'])).toMatch(/^org-[0-9a-f]{18}$/);
    expect(out.client_secret?.startsWith('sgs_')).toBe(true);
    expect(creds[0]).toMatchObject({ client_type: 'CONFIDENTIAL', installation_id: 'inst-1' });
  });
  it('a public client has no secret and acts only for a user', async () => {
    const { svc, creds } = harness();
    const out = await svc.createPrivateApplication(admin, body({ client_type: 'PUBLIC', redirect_uris: ['http://127.0.0.1/cb'] }), 'r');
    expect(out.client_secret).toBeNull();
    expect(creds[0]).toMatchObject({ client_type: 'PUBLIC' });
    expect(await reason(harness().svc.createPrivateApplication(admin, body({ client_type: 'PUBLIC', modes: ['APPLICATION'], integration_role: 'sign_sender' }), 'r'))).toBe('client_type');
  });
  it('redirect URIs: https or loopback http, no fragment; USER mode needs one', async () => {
    expect(await reason(harness().svc.createPrivateApplication(admin, body({ redirect_uris: ['http://crm.example.com/cb'] }), 'r'))).toBe('redirect_uris');
    expect(await reason(harness().svc.createPrivateApplication(admin, body({ redirect_uris: ['https://crm.example.com/cb#x'] }), 'r'))).toBe('redirect_uris');
    expect(await reason(harness().svc.createPrivateApplication(admin, body({ redirect_uris: [] }), 'r'))).toBe('redirect_uris');
  });
  it('another organization’s private application cannot be installed (reads as not found)', async () => {
    const other = { id: 'x', key: 'org-other', status: 'ACTIVE', owner_tenant_id: '99999999-9999-7999-8999-999999999999', requested_permissions: ['sign:envelope:read'], modes: ['USER'], assertable_roles: [] };
    expect(await reason(harness({ app: other }).svc.install(admin, { application_key: 'org-other', granted_permissions: ['sign:envelope:read'], modes: ['USER'] }, 'r'))).toBe('NOT_FOUND');
  });
});

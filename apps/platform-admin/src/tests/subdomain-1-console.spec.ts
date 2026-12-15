import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { REQUIRED_SCOPES_KEY } from '@aramo/authorization';
import type { AuthContextType } from '@aramo/auth';

import { PlatformController } from '../app/platform/platform.controller.js';

// SUBDOMAIN-1 (LOCKED) S-5 (console "Set subdomain"). The S-4 Business-signup half moved to
// apps/org-service/src/tests/subdomain-1-signup.spec.ts with the signup (D-7(b) D-5 (a)).

describe('SUBDOMAIN-1 S-5 — console "Set subdomain"', () => {
  const T = '01900000-0000-7000-8000-0000000000c1';
  const auth = { sub: '01900000-0000-7000-8000-000000000001', tenant_id: '01900000-0000-7000-8000-000000000100', consumer_type: 'platform' } as unknown as AuthContextType;
  function console_() {
    const tenantSvc = { getTenantById: vi.fn(async () => ({ id: T, name: 'Manjal', kind: 'BUSINESS' })) };
    // D-7(b) — the write is org-service's tenants/subdomain command (setOnce, source platform, runs there).
    const org = { setTenantSubdomain: vi.fn(async () => ({ subdomain: 'manjal', host: 'manjal.aramo.ai', suggestion: null, can_set: false })) };
    // D-7(b) R-3 — the tenant check is the org console's tenant detail.
    const orgConsole = { tenantDetail: vi.fn(async (q: { tenant_id: string }) => ({ tenant: { ...(await tenantSvc.getTenantById()), id: q.tenant_id, slug: null } })) };
    const c = new PlatformController({} as never, org as never, orgConsole as never);
    return { c, subdomains: { setOnce: org.setTenantSubdomain } };
  }

  it('declares platform:tenant:lifecycle:manage', () => {
    expect(Reflect.getMetadata(REQUIRED_SCOPES_KEY, PlatformController.prototype.setTenantSubdomain)).toEqual(['platform:tenant:lifecycle:manage']);
  });

  it('sets the address once through the org-service command, as the operator', async () => {
    const { c, subdomains } = console_();
    expect(await c.setTenantSubdomain(T, { subdomain: 'manjal' }, auth, 'r')).toMatchObject({ subdomain: 'manjal', can_set: false });
    expect(subdomains.setOnce).toHaveBeenCalledWith({ tenant_id: T, subdomain: 'manjal', actor_user_id: auth.sub, request_id: 'r' });
  });

  it('refuses a missing value (400) and a non-platform session', async () => {
    const { c, subdomains } = console_();
    await expect(c.setTenantSubdomain(T, {}, auth, 'r')).rejects.toMatchObject({ statusCode: 400 });
    await expect(c.setTenantSubdomain(T, { subdomain: 'manjal' }, { ...auth, consumer_type: 'ats' } as AuthContextType, 'r')).rejects.toBeDefined();
    expect(subdomains.setOnce).not.toHaveBeenCalled();
  });
});

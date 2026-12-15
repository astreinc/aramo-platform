import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { REQUIRED_SCOPES_KEY } from '@aramo/authorization';
import type { AuthContextType } from '@aramo/auth';

import { PlatformController } from '../app/platform/platform.controller.js';
import { SignSignupService, SignupBudget } from '../app/signup/sign-signup.service.js';

// SUBDOMAIN-1 (LOCKED) S-4 (Business signup) and S-5 (console "Set subdomain").

const ORG = {
  legal_name: 'Manjal Trading LLC',
  address_line1: '1 Main St',
  city: 'Austin',
  state_province: 'TX',
  postal_code: '78701',
  country_code: 'US',
  primary_contact_email: 'billing@manjal.co.in',
  primary_contact_name: 'Pat Owner',
  signer_title: 'Director',
  authority_attested: true,
};

function signup(opts: { status?: string; available?: boolean } = {}) {
  const requests = {
    findByTokenHash: vi.fn(async () => ({
      id: 'req-1', status: opts.status ?? 'PENDING', email: 'shop@manjal.co.in', organization_name: 'Manjal', display_name: null,
      expires_at: new Date(Date.now() + 3_600_000), created_at: new Date(),
    })),
    // Losing the claim answers PROVISIONING: nothing is created here.
    claim: vi.fn(async () => false),
  };
  const subdomains = {
    suggestionFor: vi.fn(async () => 'manjal'),
    availability: vi.fn(async (raw: string) => ({ subdomain: raw.trim().toLowerCase(), available: opts.available ?? true, reason: opts.available === false ? 'subdomain_taken' : null })),
  };
  const svc = new SignSignupService(
    requests as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    new SignupBudget(), {} as never, {} as never, [], undefined, subdomains as never,
  );
  return { svc, requests, subdomains };
}
const TOKEN = 'x'.repeat(40);
const reasonOf = (p: Promise<unknown>) =>
  p.then(() => 'ok', (e: { statusCode?: number; context?: { details?: { reason?: string; subdomain_reason?: string } } }) => `${e.statusCode}:${e.context?.details?.subdomain_reason ?? e.context?.details?.reason}`);

describe('SUBDOMAIN-1 S-4 — Business signup', () => {
  it('preview suggests the work-email domain’s name (never the organization name)', async () => {
    const { svc, subdomains } = signup();
    expect(await svc.preview(TOKEN, 'r')).toMatchObject({ suggested_subdomain: 'manjal' });
    expect(subdomains.suggestionFor).toHaveBeenCalledWith('shop@manjal.co.in', null, expect.any(Date));
  });

  it('a provisioned link suggests nothing', async () => {
    expect(await signup({ status: 'PROVISIONED' }).svc.preview(TOKEN, 'r')).toMatchObject({ suggested_subdomain: null });
  });

  it('the live check needs a live link and answers the server availability', async () => {
    const { svc } = signup({ available: false });
    expect(await svc.checkSubdomain(TOKEN, 'Manjal', 'r')).toEqual({ subdomain: 'manjal', available: false, reason: 'subdomain_taken' });
    await expect(signup({ status: 'PROVISIONED' }).svc.checkSubdomain(TOKEN, 'manjal', 'r')).rejects.toMatchObject({ statusCode: 404 });
    await expect(signup().svc.checkSubdomain('short', 'manjal', 'r')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('complete refuses a malformed or reserved address before anything is claimed', async () => {
    for (const [bad, want] of [['ab', '400:too_short'], ['sign', '400:reserved'], ['xn--abc', '400:punycode'], [42, '400:invalid_characters']] as const) {
      const { svc, requests } = signup();
      expect(await reasonOf(svc.complete({ token: TOKEN, organization: ORG, subdomain: bad, ip: '203.0.113.9', request_id: 'r' }))).toBe(want);
      expect(requests.claim).not.toHaveBeenCalled();
    }
  });

  it('a well-formed address passes on to the claim; without one the available suggestion is used', async () => {
    const chosen = signup();
    expect(await chosen.svc.complete({ token: TOKEN, organization: ORG, subdomain: 'Manjal', ip: '203.0.113.9', request_id: 'r' })).toMatchObject({ status: 'PROVISIONING' });
    expect(chosen.requests.claim).toHaveBeenCalledTimes(1);
    expect(chosen.subdomains.suggestionFor).not.toHaveBeenCalled();
    const older = signup();
    expect(await older.svc.complete({ token: TOKEN, organization: ORG, ip: '203.0.113.9', request_id: 'r' })).toMatchObject({ status: 'PROVISIONING' });
    expect(older.subdomains.suggestionFor).toHaveBeenCalledTimes(1);
  });
});

describe('SUBDOMAIN-1 S-5 — console "Set subdomain"', () => {
  const T = '01900000-0000-7000-8000-0000000000c1';
  const auth = { sub: '01900000-0000-7000-8000-000000000001', tenant_id: '01900000-0000-7000-8000-000000000100', consumer_type: 'platform' } as unknown as AuthContextType;
  function console_() {
    const tenantSvc = { getTenantById: vi.fn(async () => ({ id: T, name: 'Manjal', kind: 'BUSINESS' })) };
    // D-7(b) — the write is org-service's tenants/subdomain command (setOnce, source platform, runs there).
    const org = { setTenantSubdomain: vi.fn(async () => ({ subdomain: 'manjal', host: 'manjal.aramo.ai', suggestion: null, can_set: false })) };
    const c = new PlatformController({} as never, tenantSvc as never, {} as never, {} as never, {} as never, {} as never, org as never);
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

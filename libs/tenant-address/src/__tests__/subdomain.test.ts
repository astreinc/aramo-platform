// SUBDOMAIN-1 (LOCKED) S-1 — the one address rule (vitest globals; the lib imports nothing).

import {
  RESERVED_SUBDOMAINS,
  SUBDOMAIN_COPY,
  SUBDOMAIN_REASONS,
  checkSubdomain,
  normalizeSubdomain,
  registrableLabel,
  subdomainHost,
  suggestSubdomainFromEmail,
} from '../index.js';

describe('SUBDOMAIN-1 S-1 — the address rule', () => {
  it('normalizes case and whitespace', () => {
    expect(normalizeSubdomain('  Manjal ')).toBe('manjal');
    expect(checkSubdomain(' Astre ')).toEqual({ ok: true, subdomain: 'astre' });
  });

  it('accepts 3–40 lowercase letters, digits and inner hyphens', () => {
    expect(checkSubdomain('abc').ok).toBe(true);
    expect(checkSubdomain('a1-b2').ok).toBe(true);
    expect(checkSubdomain('a'.repeat(40)).ok).toBe(true);
  });

  it('refuses with a stable reason', () => {
    expect(checkSubdomain('ab')).toMatchObject({ ok: false, reason: 'too_short' });
    expect(checkSubdomain('a'.repeat(41))).toMatchObject({ ok: false, reason: 'too_long' });
    expect(checkSubdomain('-abc')).toMatchObject({ ok: false, reason: 'invalid_characters' });
    expect(checkSubdomain('abc-')).toMatchObject({ ok: false, reason: 'invalid_characters' });
    expect(checkSubdomain('ab c')).toMatchObject({ ok: false, reason: 'invalid_characters' });
    expect(checkSubdomain('a.bc')).toMatchObject({ ok: false, reason: 'invalid_characters' });
    expect(checkSubdomain('xn--80ak6aa92e')).toMatchObject({ ok: false, reason: 'punycode' });
  });

  it('reserves every platform host (recon §6 risk 1) and the original set', () => {
    for (const name of ['sign', 'esign', 'staging-api', 'ats', 'eu', 'org', 'login', 'id', 'admin', 'www', 'api', 'auth']) {
      expect(RESERVED_SUBDOMAINS.has(name)).toBe(true);
      // Two-letter names are already refused as too short; the rest as reserved.
      expect(checkSubdomain(name)).toMatchObject({ ok: false, reason: name.length < 3 ? 'too_short' : 'reserved' });
    }
    expect(checkSubdomain('zzz-extra', new Set(['zzz-extra']))).toMatchObject({ ok: false, reason: 'reserved' });
    // An existing tenant name is not reserved.
    expect(checkSubdomain('astre').ok).toBe(true);
  });

  it('has words for every reason', () => {
    for (const r of SUBDOMAIN_REASONS) expect(SUBDOMAIN_COPY[r].length).toBeGreaterThan(0);
    expect(SUBDOMAIN_REASONS).toHaveLength(9);
  });
});

describe('SUBDOMAIN-1 S-1 — the suggestion (never the organization name)', () => {
  it('uses the registrable name of the domain, handling multi-part suffixes', () => {
    expect(registrableLabel('manjal.co.in')).toBe('manjal');
    expect(registrableLabel('acme.co.uk')).toBe('acme');
    expect(registrableLabel('astreinc.com')).toBe('astreinc');
    expect(registrableLabel('mail.acme.com')).toBe('acme');
    expect(registrableLabel('co.in')).toBeNull();
    expect(registrableLabel('localhost')).toBeNull();
  });

  it('suggests from a work email', () => {
    expect(suggestSubdomainFromEmail('shop@manjal.co.in')).toBe('manjal');
    expect(suggestSubdomainFromEmail('Purush@AstreInc.com')).toBe('astreinc');
    expect(suggestSubdomainFromEmail('no-at-sign')).toBeNull();
  });

  it('suggests nothing when the name would break the rule', () => {
    expect(suggestSubdomainFromEmail('x@ab.com')).toBeNull(); // too short
    expect(suggestSubdomainFromEmail('x@sign.com')).toBeNull(); // reserved
  });

  it('shows the full host', () => {
    expect(subdomainHost('manjal')).toBe('manjal.aramo.ai');
  });
});

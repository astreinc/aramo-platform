// COMING-SOON-1 (LOCKED d81df592) §4 — the one "coming soon" rule (R-2), the tenant-kind filter (K-D1),
// the one set of feature names (R-4) and the D-4 AI hold, all decided in libs/subscription.
import { describe, expect, it } from 'vitest';

import { FEATURE_AVAILABILITY, type FeatureAvailability } from '../lib/billing/feature-availability.js';
import { SIGN_FEATURE_LABELS, SIGN_ROADMAP, advertisingHeld, featureLabel, signComingSoon, type SignRoadmapEntry } from '../lib/billing/sign-roadmap.js';

const ROADMAP: readonly SignRoadmapEntry[] = [
  { key: 'launched', label: 'Launched', feature_keys: ['x.a', 'x.b'], tenant_kinds: ['PERSONAL', 'BUSINESS'] },
  { key: 'half', label: 'Half launched', feature_keys: ['x.a', 'x.c'], tenant_kinds: ['PERSONAL', 'BUSINESS'] },
  { key: 'unbuilt', label: 'Not built', feature_keys: [], tenant_kinds: ['PERSONAL', 'BUSINESS'] },
  { key: 'business', label: 'Business only', feature_keys: ['x.c'], tenant_kinds: ['BUSINESS'] },
];
const REGISTRY: Readonly<Record<string, FeatureAvailability>> = { 'x.a': 'AVAILABLE', 'x.b': 'AVAILABLE', 'x.c': 'NOT_AVAILABLE' };

describe('COMING-SOON-1 R-2 — what is "coming soon"', () => {
  it('drops an entry whose every switch is AVAILABLE; keeps one with any switch off, and one with none', () => {
    expect(signComingSoon(null, REGISTRY, ROADMAP).map((e) => e.key)).toEqual(['half', 'unbuilt', 'business']);
  });

  it('K-D1 — a Business-only entry is not shown to a Personal account', () => {
    expect(signComingSoon('PERSONAL', REGISTRY, ROADMAP).map((e) => e.key)).toEqual(['half', 'unbuilt']);
    expect(signComingSoon('BUSINESS', REGISTRY, ROADMAP).map((e) => e.key)).toEqual(['half', 'unbuilt', 'business']);
  });

  it('launching a feature removes it with no screen change', () => {
    const launched = { ...REGISTRY, 'x.c': 'AVAILABLE' as const };
    expect(signComingSoon('BUSINESS', launched, ROADMAP).map((e) => e.key)).toEqual(['unbuilt']);
  });

  it('returns only key and label', () => {
    expect(signComingSoon('BUSINESS', REGISTRY, ROADMAP)[0]).toEqual({ key: 'half', label: 'Half launched' });
  });
});

describe('COMING-SOON-1 — the real list', () => {
  it('every feature key it names is a real launch switch (a typo would pin an entry on the card)', () => {
    for (const e of SIGN_ROADMAP) for (const k of e.feature_keys) expect(Object.keys(FEATURE_AVAILABILITY), `${e.key}: ${k}`).toContain(k);
  });

  it('keys are unique', () => {
    expect(new Set(SIGN_ROADMAP.map((e) => e.key)).size).toBe(SIGN_ROADMAP.length);
  });

  it('§3 — on today’s switches, Templates, Reports, Delegate signing and Forms are off the card; 16 entries stay for Business', () => {
    const business = signComingSoon('BUSINESS').map((e) => e.label);
    expect(business).not.toContain('Templates');
    expect(business).not.toContain('Reports');
    expect(business).not.toContain('Delegate signing');
    expect(business).not.toContain('Forms'); // FORMS-1 F-D7: AVAILABLE 2026-12-17
    expect(business).toContain('AI summary & assistant'); // K-D2: the D-4 hold does not cover the card
    expect(business).toHaveLength(16);
  });

  it('K-D1 — Personal does not see Custom roles', () => {
    const personal = signComingSoon('PERSONAL').map((e) => e.label);
    expect(personal).not.toContain('Custom roles');
    expect(personal).not.toContain('Forms');
    expect(personal).toHaveLength(15);
  });
});

describe('COMING-SOON-1 R-4 — one set of feature names and the D-4 hold', () => {
  it('every launch switch has a name', () => {
    for (const k of Object.keys(FEATURE_AVAILABILITY)) expect(SIGN_FEATURE_LABELS[k], k).toBeTruthy();
  });

  it('an unnamed key reads as words, never the raw key', () => {
    expect(featureLabel('sign.custom_domain')).toBe('Custom domain');
    expect(featureLabel('sign.some_new_thing')).toBe('Some new thing');
  });

  it('holds every AI feature, and nothing else', () => {
    expect(advertisingHeld('sign.ai_assist_summary')).toBe(true);
    expect(advertisingHeld('sign.mcp')).toBe(false);
    expect(advertisingHeld('sign.custom_domain')).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { DisabledSmsAdapter, LogSmsAdapter } from '@aramo/identity-contracts';

import { PersonalRiskService, evaluatePersonalSend, restrictionInForce, type TenantRiskStateView } from '../lib/personal/personal-risk.service.js';

// Aramo-Sign-Personal-Free-Launch-Directive-v1_1 (LOCKED) §6.3 / §6.6 — the Personal send gate. Moved from
// libs/identity/src/tests/personal-free.spec.ts with PersonalRiskService (D-7(b) S4b: the risk state is Sign's).

const audit = { record: async () => undefined };

describe('§6.3 / §6.6 send gate', () => {
  const now = new Date('2026-10-21T12:00:00Z');
  const base: TenantRiskStateView = {
    tenant_id: 't',
    state: 'clear',
    step_up_required: false,
    review_pending: false,
    phone_e164: '+12025550123',
    phone_verified_at: null,
    restricted_until: null,
    reason: null,
    decided_by: null,
    step_up_cleared_by: null,
    created_at: now,
    updated_at: now,
  };
  const allowed = ['US', 'IN'];
  const at = (v: TenantRiskStateView | null, ip_country: string | null = 'US') => evaluatePersonalSend(v, { ip_country, now, allowed_countries: allowed });
  const old: TenantRiskStateView = { ...base, created_at: new Date(now.getTime() - 8 * 86_400_000) };

  it('clear in US / IN sends; no risk row fails closed', () => {
    expect(at(base)).toEqual({ ok: true, location: 'inside' });
    expect(at(base, 'in')).toEqual({ ok: true, location: 'inside' });
    expect(at(null)).toEqual({ ok: false, reason: 'personal_review_pending' });
  });

  it('review, restricted (indefinite or future) and closed block; an expired pause does not', () => {
    expect(at({ ...base, state: 'review' })).toEqual({ ok: false, reason: 'personal_review_pending' });
    expect(at({ ...base, state: 'restricted' })).toEqual({ ok: false, reason: 'personal_restricted' });
    expect(at({ ...base, state: 'restricted', restricted_until: new Date(now.getTime() + 1000) })).toEqual({ ok: false, reason: 'personal_restricted' });
    expect(at({ ...base, state: 'restricted', restricted_until: new Date(now.getTime() - 1000) })).toEqual({ ok: true, location: 'inside' });
    expect(at({ ...base, state: 'closed' })).toEqual({ ok: false, reason: 'personal_restricted' });
    // Correction D — a review owed under an expired automatic pause still holds sending.
    expect(at({ ...base, state: 'restricted', review_pending: true, restricted_until: new Date(now.getTime() - 1000) })).toEqual({ ok: false, reason: 'personal_review_pending' });
    expect(restrictionInForce({ state: 'clear', restricted_until: null }, now)).toBe(false);
  });

  it('outstanding step-up needs phone assurance', () => {
    expect(at({ ...base, step_up_required: true })).toEqual({ ok: false, reason: 'phone_verification_required', location: 'inside' });
    expect(at({ ...base, step_up_required: true, phone_verified_at: now })).toEqual({ ok: true, location: 'inside' });
  });

  it('outside US / IN or UNKNOWN: allowed for an established account (no phone rule); never personal_location_not_supported', () => {
    expect(at(old, 'GB')).toEqual({ ok: true, location: 'outside' });
    expect(at(old, null)).toEqual({ ok: true, location: 'unknown' });
    for (const c of ['GB', null, 'BR']) expect(JSON.stringify(at(old, c))).not.toContain('personal_location_not_supported');
  });

  it('outside / UNKNOWN on a young account (< 7 days) or with a step-up outstanding → review (flagged)', () => {
    expect(at(base, 'GB')).toEqual({ ok: false, reason: 'personal_review_pending', location: 'outside', flag_review: 'send_location_outside' });
    expect(at(base, null)).toEqual({ ok: false, reason: 'personal_review_pending', location: 'unknown', flag_review: 'send_location_unknown' });
    expect(at({ ...base, created_at: new Date(now.getTime() - 7 * 86_400_000) }, 'GB')).toEqual({ ok: true, location: 'outside' });
    expect(at({ ...old, step_up_required: true }, 'GB')).toMatchObject({ ok: false, reason: 'personal_review_pending', flag_review: 'send_location_outside' });
    // A satisfied step-up is not an open signal.
    expect(at({ ...old, step_up_required: true, phone_verified_at: now }, 'GB')).toEqual({ ok: true, location: 'outside' });
    // Review / restriction keep their own refusals (no extra flag).
    expect(at({ ...old, state: 'review' }, 'GB')).toEqual({ ok: false, reason: 'personal_review_pending' });
    expect(at({ ...old, state: 'restricted' }, null)).toEqual({ ok: false, reason: 'personal_restricted' });
  });

  it('review lifts the phone step only while SMS is unavailable', () => {
    const noSms = new PersonalRiskService({} as never, audit, new DisabledSmsAdapter());
    const sms = new PersonalRiskService({} as never, audit, new LogSmsAdapter());
    expect(noSms.reviewClearsStepUp({ step_up_required: true, phone_verified_at: null })).toBe(true);
    expect(noSms.reviewClearsStepUp({ step_up_required: true, phone_verified_at: now })).toBe(false);
    expect(noSms.reviewClearsStepUp({ step_up_required: false, phone_verified_at: null })).toBe(false);
    expect(sms.reviewClearsStepUp({ step_up_required: true, phone_verified_at: null })).toBe(false);
    expect(noSms.phoneVerificationAvailable()).toBe(false);
    expect(sms.phoneVerificationAvailable()).toBe(true);
  });
});


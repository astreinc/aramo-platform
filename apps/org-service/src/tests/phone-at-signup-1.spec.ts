import { resolve } from 'node:path';

import { AramoError } from '@aramo/common';
import { type PersonalSignupRow, type SignupRequestRow } from '@aramo/identity';
import { hashPersonalOtp, type SignupSmsOutcome } from '@aramo/identity-contracts';
import { LEGAL_DOCUMENTS } from '@aramo/commerce-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LegalTextSource } from '../app/signup/legal-text.source.js';
import { PersonalSignupService } from '../app/signup/personal-signup.service.js';
import { SignSignupService, SignupBudget } from '../app/signup/sign-signup.service.js';

// PHONE-AT-SIGNUP-1 (LOCKED 31706c5d) — every new account verifies a mobile number at signup
// when SMS can reach it (A1/A2/A3), a number SMS can't reach is recorded unverified and signup
// goes on (A5; never review), the codes go through the one sender (B1), and the switch off
// changes nothing (A8). In-memory collaborators; a fixed clock (no wall-clock time bombs).

const REPO_ROOT = resolve(__dirname, '../../../..');
const NOW = new Date('2026-11-03T15:00:00Z');
const SIGNUP_ID = '01900000-0000-7000-8000-0000000a2200';
const US_PHONE = '+12025550101';
const IN_PHONE = '+919876543210';

const doc = (key: string, version: string) => LEGAL_DOCUMENTS.find((d) => d.key === key && d.version === version)!;
const ACCEPT = [doc('sign.terms_of_service', '2.0'), doc('aramo.privacy_notice', '1.0'), doc('aramo.acceptable_use_policy', '1.0')].map((d) => ({ key: d.key, version: d.version }));

function fakeSender(over: { reach?: boolean | 'throw'; outcome?: SignupSmsOutcome } = {}) {
  return {
    reachable: vi.fn(async (_to: string) => {
      if (over.reach === 'throw') throw new Error('sign-service down');
      return over.reach ?? true;
    }),
    sendCode: vi.fn(async (_input: { to_e164: string; code: string; ttl_minutes: number; reference: string }) => over.outcome ?? 'sent'),
  };
}
type FakeSender = ReturnType<typeof fakeSender>;

async function refusalOf(p: Promise<unknown>): Promise<{ status: number; reason: unknown; field: unknown }> {
  try {
    await p;
  } catch (err) {
    if (!(err instanceof AramoError)) throw err;
    const d = err.context.details as Record<string, unknown> | undefined;
    return { status: err.statusCode, reason: d?.['reason'], field: d?.['field'] };
  }
  throw new Error('expected a refusal');
}

beforeEach(() => {
  process.env['SIGN_SIGNUP_PHONE_VERIFY'] = '1';
});
afterEach(() => {
  delete process.env['SIGN_SIGNUP_PHONE_VERIFY'];
});

// ── Personal ────────────────────────────────────────────────────────────────────

function personalRow(over: Partial<PersonalSignupRow> = {}): PersonalSignupRow {
  return {
    id: SIGNUP_ID,
    email: 'pat.person@gmail.com',
    canonical_email: 'patperson@gmail.com',
    display_name: 'Pat Person',
    phone_e164: US_PHONE,
    declared_residence: 'US',
    ip: null,
    ip_country: null,
    phone_region: 'US',
    network_kind: 'unknown',
    geo_evidence: null,
    email_otp_hash: hashPersonalOtp(SIGNUP_ID, 'email', '111111'),
    email_otp_expires_at: new Date(NOW.getTime() + 600_000),
    email_otp_attempts: 0,
    email_otp_sent_count: 1,
    email_otp_last_sent_at: NOW,
    email_verified_at: null,
    phone_otp_hash: null,
    phone_otp_expires_at: null,
    phone_otp_attempts: 0,
    phone_otp_sent_count: 0,
    phone_otp_last_sent_at: null,
    phone_verified_at: null,
    risk_points: 0,
    risk_signals: [],
    decision: 'allow',
    invite_id: null,
    accepted_documents: null,
    accepted_ip: null,
    accepted_at: null,
    status: 'PENDING',
    failure_code: null,
    tenant_id: null,
    owner_user_id: null,
    provisioned_at: null,
    attest_key_id: null,
    expires_at: new Date(NOW.getTime() + 24 * 3600 * 1000),
    created_at: NOW,
    updated_at: NOW,
    ...over,
  };
}

function personal(signup: PersonalSignupRow, sender: FakeSender | null = fakeSender(), smsConfigured = false) {
  let current = signup;
  const requests = {
    findById: vi.fn(async () => current),
    markEmailVerified: vi.fn(async () => true),
    recordEmailAttempt: vi.fn(async () => undefined),
    phoneSendsSince: vi.fn(async () => 0),
    setPhoneOtp: vi.fn(async (_id: string, hash: string, expires_at: Date) => {
      current = { ...current, phone_otp_hash: hash, phone_otp_expires_at: expires_at };
    }),
    recordPhoneAttempt: vi.fn(async () => undefined),
    markPhoneVerified: vi.fn(async () => undefined),
    findResumableLapsed: vi.fn(async () => null),
    claimForProvisioning: vi.fn(async () => true),
    completeProvisioning: vi.fn(async (_args: Record<string, unknown>) => undefined),
    markFailed: vi.fn(async () => undefined),
  };
  const identity = {
    findUserByEmail: vi.fn(async () => null),
    resolveRoleIdsByKeys: vi.fn(async () => ['role-owner']),
    createFederatedOwnerNoSub: vi.fn(async () => ({ user: { id: 'user-1' } })),
  };
  const sms = { configured: smsConfigured, send: vi.fn(async () => ({ ok: true, ref: 'log-1' })) };
  const svc = new PersonalSignupService(
    requests as never,
    identity as never,
    {} as never,
    {} as never,
    { provisionTenant: vi.fn(async () => ({ id: 'tenant-1' })), deactivateTenant: vi.fn() } as never,
    { grantCapabilities: vi.fn(async () => undefined) } as never,
    { enrollEnforcedTenant: vi.fn(async () => undefined) } as never,
    { record: vi.fn(async () => undefined) } as never,
    new SignupBudget(),
    { send: vi.fn(async () => ({ message_id: 'm' })) } as never,
    {} as never,
    sms as never,
    { verify: vi.fn() } as never,
    { verify: vi.fn() } as never,
    new LegalTextSource(REPO_ROOT),
    LEGAL_DOCUMENTS,
    sender as never,
  );
  return { svc, requests, sms, sender, codeSent: () => current.phone_otp_hash };
}

const verifyEmail = (h: ReturnType<typeof personal>) => h.svc.verifyEmail({ signup_id: SIGNUP_ID, code: '111111', request_id: 'r', now: NOW });
const complete = (h: ReturnType<typeof personal>) => h.svc.complete({ signup_id: SIGNUP_ID, accept: ACCEPT, ip: '203.0.113.9', request_id: 'r', now: NOW });

describe('PHONE-AT-SIGNUP-1 — Personal (switch on)', () => {
  it('A2: a number SMS can reach gets the phone step for every decision (allow, step_up, review)', async () => {
    for (const decision of ['allow', 'step_up', 'review']) {
      const h = personal(personalRow({ decision }));
      expect(await verifyEmail(h)).toEqual({ next: 'phone' });
      expect(h.sender?.reachable).toHaveBeenCalledWith(US_PHONE);
    }
  });

  it('A5: a number SMS can’t reach skips the step (terms; review stays review) — never review for lack of SMS', async () => {
    expect(await verifyEmail(personal(personalRow({ phone_e164: IN_PHONE, decision: 'allow' }), fakeSender({ reach: false })))).toEqual({ next: 'terms' });
    expect(await verifyEmail(personal(personalRow({ phone_e164: IN_PHONE, decision: 'step_up' }), fakeSender({ reach: false })))).toEqual({ next: 'terms' });
    expect(await verifyEmail(personal(personalRow({ phone_e164: IN_PHONE, decision: 'review' }), fakeSender({ reach: false })))).toEqual({ next: 'review' });
  });

  it('an unknown reach answer fails closed (503, retryable) BEFORE the address is marked verified', async () => {
    const h = personal(personalRow(), fakeSender({ reach: 'throw' }));
    expect(await refusalOf(verifyEmail(h))).toMatchObject({ status: 503, reason: 'signup_sms_unavailable' });
    expect(h.requests.markEmailVerified).not.toHaveBeenCalled();
  });

  it('B1: the code goes through the one sender (never the old SMS port), 10 minutes, referenced to the signup', async () => {
    const h = personal(personalRow({ status: 'EMAIL_VERIFIED' }), fakeSender(), true);
    expect(await h.svc.sendPhoneCode({ signup_id: SIGNUP_ID, request_id: 'r', now: NOW })).toEqual({ sent: true });
    expect(h.sender?.sendCode).toHaveBeenCalledWith({ to_e164: US_PHONE, code: expect.stringMatching(/^\d{6}$/), ttl_minutes: 10, reference: `signup:${SIGNUP_ID}` });
    expect(h.sms.send).not.toHaveBeenCalled();
    expect(h.codeSent()).not.toBeNull();
  });

  it('sender outcomes: unreachable → sent:false; opted out → phone_opted_out; failed → 503 signup_sms_not_sent', async () => {
    const at = (outcome: SignupSmsOutcome) => personal(personalRow({ status: 'EMAIL_VERIFIED' }), fakeSender({ outcome }));
    expect(await at('unreachable').svc.sendPhoneCode({ signup_id: SIGNUP_ID, request_id: 'r', now: NOW })).toEqual({ sent: false });
    expect(await refusalOf(at('opted_out').svc.sendPhoneCode({ signup_id: SIGNUP_ID, request_id: 'r', now: NOW }))).toMatchObject({ status: 400, reason: 'phone_opted_out' });
    expect(await refusalOf(at('failed').svc.sendPhoneCode({ signup_id: SIGNUP_ID, request_id: 'r', now: NOW }))).toMatchObject({ status: 503, reason: 'signup_sms_not_sent' });
    const unreachable = personal(personalRow({ status: 'EMAIL_VERIFIED', phone_e164: IN_PHONE }), fakeSender({ reach: false }));
    expect(await unreachable.svc.sendPhoneCode({ signup_id: SIGNUP_ID, request_id: 'r', now: NOW })).toEqual({ sent: false });
    expect(unreachable.sender?.sendCode).not.toHaveBeenCalled();
  });

  it('verify-phone: a review decision is told about review after the phone step', async () => {
    const code = '424242';
    const h = personal(personalRow({ status: 'EMAIL_VERIFIED', decision: 'review', phone_otp_hash: hashPersonalOtp(SIGNUP_ID, 'phone', code), phone_otp_expires_at: new Date(NOW.getTime() + 600_000) }));
    expect(await h.svc.verifyPhone({ signup_id: SIGNUP_ID, code, request_id: 'r', now: NOW })).toEqual({ next: 'review' });
    expect(h.requests.markPhoneVerified).toHaveBeenCalled();
  });

  it('A1 at complete: a reachable, unverified number is refused (phone_not_verified) before anything is created', async () => {
    const h = personal(personalRow({ status: 'EMAIL_VERIFIED' }));
    expect(await refusalOf(complete(h))).toMatchObject({ status: 400, reason: 'phone_not_verified', field: 'phone' });
    expect(h.requests.claimForProvisioning).not.toHaveBeenCalled();
  });

  it('A4: a verified number completes and lands on the owner’s User (record_user_phone); no hold for a step_up decision', async () => {
    const h = personal(personalRow({ status: 'EMAIL_VERIFIED', decision: 'step_up', phone_verified_at: NOW }));
    expect(await complete(h)).toMatchObject({ status: 'PROVISIONED', held: null });
    expect(h.requests.completeProvisioning).toHaveBeenCalledWith(expect.objectContaining({ sms_available: true, record_user_phone: true }));
    expect(h.sender?.reachable).not.toHaveBeenCalled();
  });

  it('A5: an unreachable number completes unverified (recorded), opens without the phone step and is never held for review', async () => {
    const h = personal(personalRow({ status: 'EMAIL_VERIFIED', decision: 'step_up', phone_e164: IN_PHONE }), fakeSender({ reach: false }));
    expect(await complete(h)).toMatchObject({ status: 'PROVISIONED', held: null });
    expect(h.requests.completeProvisioning).toHaveBeenCalledWith(expect.objectContaining({ sms_available: false, record_user_phone: true }));
  });
});

describe('PHONE-AT-SIGNUP-1 — Personal (switch off: exactly as before, A8)', () => {
  it('no sender is asked; step_up follows the SMS port; allow goes to terms; nothing is recorded on User', async () => {
    delete process.env['SIGN_SIGNUP_PHONE_VERIFY'];
    const sender = fakeSender();
    expect(await verifyEmail(personal(personalRow({ decision: 'allow' }), sender, true))).toEqual({ next: 'terms' });
    expect(await verifyEmail(personal(personalRow({ decision: 'step_up' }), sender, true))).toEqual({ next: 'phone' });
    expect(await verifyEmail(personal(personalRow({ decision: 'step_up' }), sender, false))).toEqual({ next: 'terms' });
    expect(await verifyEmail(personal(personalRow({ decision: 'review' }), sender, true))).toEqual({ next: 'review' });
    const h = personal(personalRow({ status: 'EMAIL_VERIFIED' }), sender, false);
    expect(await complete(h)).toMatchObject({ status: 'PROVISIONED' });
    expect(h.requests.completeProvisioning).toHaveBeenCalledWith(expect.objectContaining({ sms_available: false, record_user_phone: false }));
    expect(sender.reachable).not.toHaveBeenCalled();
    expect(sender.sendCode).not.toHaveBeenCalled();
  });

  it('switch on but no sender bound behaves as off', async () => {
    expect(await verifyEmail(personal(personalRow({ decision: 'allow' }), null, true))).toEqual({ next: 'terms' });
  });
});

// ── Business ────────────────────────────────────────────────────────────────────

const TOKEN = 'x'.repeat(40);
const ORG = {
  legal_name: 'Acme Widgets LLC',
  address_line1: '1 Main St',
  city: 'Austin',
  state_province: 'TX',
  postal_code: '78701',
  country_code: 'US',
  primary_contact_email: 'billing@acme.example',
  primary_contact_name: 'Pat Owner',
  signer_title: 'CEO',
  authority_attested: true,
};

function businessRow(over: Partial<SignupRequestRow> = {}): SignupRequestRow {
  return {
    id: 'req-1',
    email: 'owner@acme.example',
    organization_name: 'Acme',
    display_name: 'Pat Owner',
    product: 'SIGN',
    expires_at: new Date(NOW.getTime() + 3_600_000),
    status: 'PENDING',
    tenant_id: null,
    owner_user_id: null,
    failure_code: null,
    attempts: 0,
    terms_ref: null,
    owner_phone_e164: null,
    phone_verified_at: null,
    phone_otp_hash: null,
    phone_otp_expires_at: null,
    phone_otp_attempts: 0,
    phone_otp_last_sent_at: null,
    phone_otp_window_start: null,
    phone_otp_sends: 0,
    created_at: NOW,
    ...over,
  };
}

function business(row: SignupRequestRow, sender: FakeSender | null = fakeSender()) {
  const requests = {
    findByTokenHash: vi.fn(async () => row),
    setOwnerPhone: vi.fn(async () => true),
    startOwnerPhoneCode: vi.fn(async (): Promise<{ ok: true; code: string } | { ok: false; reason: 'rate_limited' | 'not_open' }> => ({ ok: true, code: '135790' })),
    verifyOwnerPhoneCode: vi.fn(async (): Promise<Record<string, unknown>> => ({ outcome: 'ok' })),
    claim: vi.fn(async () => true),
    markProvisioned: vi.fn(async () => undefined),
    markFailed: vi.fn(async () => undefined),
  };
  const identityRepo = { recordUserPhone: vi.fn(async () => undefined), findMembershipTenantIdsForUser: vi.fn(async () => []) };
  const identity = {
    findUserByEmail: vi.fn(async () => null),
    resolveRoleIdsByKeys: vi.fn(async () => ['r1', 'r2']),
    createFederatedOwnerNoSub: vi.fn(async () => ({ user: { id: 'owner-1' } })),
  };
  const tenantSvc = { findByNameCaseInsensitive: vi.fn(async () => null), provisionTenant: vi.fn(async () => ({ id: 'tenant-9' })), deactivateTenant: vi.fn() };
  const region = { lockUs: vi.fn(async () => undefined), lock: vi.fn(), recordAttestation: vi.fn(async () => undefined) };
  const svc = new SignSignupService(
    requests as never,
    identityRepo as never,
    {} as never,
    identity as never,
    tenantSvc as never,
    { grantCapabilities: vi.fn(async () => undefined) } as never,
    { enrollEnforcedTenant: vi.fn(async () => undefined) } as never,
    region as never,
    { send: vi.fn(async () => ({ message_id: 'm' })) } as never,
    new SignupBudget(),
    { record: vi.fn() } as never,
    { isDomainHeld: vi.fn(async () => false), claimOf: vi.fn() } as never,
    [],
    undefined,
    undefined,
    sender as never,
  );
  const completeIt = () => svc.complete({ token: TOKEN, organization: ORG, ip: '203.0.113.9', request_id: 'r', now: NOW });
  return { svc, requests, identityRepo, sender, completeIt };
}

describe('PHONE-AT-SIGNUP-1 — Business (switch on, A3)', () => {
  it('preview tells the wizard to ask for the owner’s mobile number', async () => {
    expect(await business(businessRow()).svc.preview(TOKEN, 'r', NOW)).toMatchObject({ owner_phone_required: true });
  });

  it('phone/send records the number on the link and texts a code through the one sender', async () => {
    const h = business(businessRow());
    expect(await h.svc.sendOwnerPhoneCode({ token: TOKEN, phone: '+1 202-555-0101', ip: '203.0.113.9', request_id: 'r', now: NOW })).toEqual({
      sent: true,
      phone_masked: expect.any(String),
      expires_in_seconds: 600,
      resend_after_seconds: 60,
    });
    expect(h.requests.setOwnerPhone).toHaveBeenCalledWith('req-1', US_PHONE, NOW);
    expect(h.sender?.sendCode).toHaveBeenCalledWith({ to_e164: US_PHONE, code: '135790', ttl_minutes: 10, reference: 'signup:req-1' });
  });

  it('A5: a number SMS can’t reach is recorded unverified and no code is issued (sent:false)', async () => {
    const h = business(businessRow(), fakeSender({ reach: false }));
    expect(await h.svc.sendOwnerPhoneCode({ token: TOKEN, phone: IN_PHONE, ip: '203.0.113.9', request_id: 'r', now: NOW })).toEqual({ sent: false, phone_masked: expect.any(String) });
    expect(h.requests.setOwnerPhone).toHaveBeenCalledWith('req-1', IN_PHONE, NOW);
    expect(h.requests.startOwnerPhoneCode).not.toHaveBeenCalled();
  });

  it('phone/send refusals: invalid number, rate limit, opted out, not delivered, provisioned link', async () => {
    expect(await refusalOf(business(businessRow()).svc.sendOwnerPhoneCode({ token: TOKEN, phone: 'abc', ip: 'i', request_id: 'r', now: NOW }))).toMatchObject({ reason: 'invalid_phone', field: 'owner_phone' });
    const limited = business(businessRow());
    limited.requests.startOwnerPhoneCode.mockResolvedValueOnce({ ok: false, reason: 'rate_limited' });
    expect(await refusalOf(limited.svc.sendOwnerPhoneCode({ token: TOKEN, phone: US_PHONE, ip: 'i', request_id: 'r', now: NOW }))).toMatchObject({ reason: 'personal_code_rate_limited' });
    expect(await refusalOf(business(businessRow(), fakeSender({ outcome: 'opted_out' })).svc.sendOwnerPhoneCode({ token: TOKEN, phone: US_PHONE, ip: 'i', request_id: 'r', now: NOW }))).toMatchObject({ reason: 'phone_opted_out' });
    expect(await refusalOf(business(businessRow(), fakeSender({ outcome: 'failed' })).svc.sendOwnerPhoneCode({ token: TOKEN, phone: US_PHONE, ip: 'i', request_id: 'r', now: NOW }))).toMatchObject({ status: 503, reason: 'signup_sms_not_sent' });
    expect(await refusalOf(business(businessRow({ status: 'PROVISIONED' })).svc.sendOwnerPhoneCode({ token: TOKEN, phone: US_PHONE, ip: 'i', request_id: 'r', now: NOW }))).toMatchObject({ status: 404 });
  });

  it('phone/verify maps the code outcomes', async () => {
    const h = business(businessRow({ owner_phone_e164: US_PHONE }));
    expect(await h.svc.verifyOwnerPhone({ token: TOKEN, code: '135790', ip: 'i', request_id: 'r', now: NOW })).toEqual({ verified: true });
    h.requests.verifyOwnerPhoneCode.mockResolvedValueOnce({ outcome: 'mismatch', attempts_remaining: 3 });
    expect(await refusalOf(h.svc.verifyOwnerPhone({ token: TOKEN, code: '000000', ip: 'i', request_id: 'r', now: NOW }))).toMatchObject({ reason: 'code_invalid' });
    h.requests.verifyOwnerPhoneCode.mockResolvedValueOnce({ outcome: 'expired' });
    expect(await refusalOf(h.svc.verifyOwnerPhone({ token: TOKEN, code: '000000', ip: 'i', request_id: 'r', now: NOW }))).toMatchObject({ reason: 'code_expired' });
  });

  it('A1 at complete: the owner’s number is required, and a reachable one must be verified — refused before any claim', async () => {
    const none = business(businessRow());
    expect(await refusalOf(none.completeIt())).toMatchObject({ reason: 'owner_phone_required', field: 'owner_phone' });
    const unverified = business(businessRow({ owner_phone_e164: US_PHONE }));
    expect(await refusalOf(unverified.completeIt())).toMatchObject({ reason: 'phone_not_verified', field: 'owner_phone' });
    expect(none.requests.claim).not.toHaveBeenCalled();
    expect(unverified.requests.claim).not.toHaveBeenCalled();
  });

  it('A4: a verified number is recorded on the owner’s User; an unreachable one is recorded unverified (A5)', async () => {
    const verified = business(businessRow({ owner_phone_e164: US_PHONE, phone_verified_at: NOW }));
    expect(await verified.completeIt()).toMatchObject({ status: 'PROVISIONED' });
    expect(verified.identityRepo.recordUserPhone).toHaveBeenCalledWith({ user_id: 'owner-1', phone_e164: US_PHONE, phone_verified_at: NOW });
    const unreachable = business(businessRow({ owner_phone_e164: IN_PHONE }), fakeSender({ reach: false }));
    expect(await unreachable.completeIt()).toMatchObject({ status: 'PROVISIONED' });
    expect(unreachable.identityRepo.recordUserPhone).toHaveBeenCalledWith({ user_id: 'owner-1', phone_e164: IN_PHONE, phone_verified_at: null });
  });
});

describe('PHONE-AT-SIGNUP-1 — Business (switch off: exactly as before, A8)', () => {
  it('no owner phone is asked or required, nothing is recorded, and the phone routes are 404', async () => {
    delete process.env['SIGN_SIGNUP_PHONE_VERIFY'];
    const h = business(businessRow());
    expect(await h.svc.preview(TOKEN, 'r', NOW)).toMatchObject({ owner_phone_required: false });
    expect(await h.completeIt()).toMatchObject({ status: 'PROVISIONED' });
    expect(h.identityRepo.recordUserPhone).not.toHaveBeenCalled();
    expect(await refusalOf(h.svc.sendOwnerPhoneCode({ token: TOKEN, phone: US_PHONE, ip: 'i', request_id: 'r', now: NOW }))).toMatchObject({ status: 404 });
    expect(await refusalOf(h.svc.verifyOwnerPhone({ token: TOKEN, code: '123456', ip: 'i', request_id: 'r', now: NOW }))).toMatchObject({ status: 404 });
  });
});

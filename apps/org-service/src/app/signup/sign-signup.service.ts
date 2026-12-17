import { createHash, randomBytes } from 'node:crypto';

import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import {
  DomainClaimService,
  IdentityProviderPolicyService,
  IdentityRepository,
  IdentityService,
  OrganizationRegionService,
  SignupRequestRepository,
  TenantRepository,
  TenantService,
  TenantSubdomainService,
  domainUnavailableError,
  subdomainError,
  type SignupRequestRow,
  type SubdomainAvailability,
} from '@aramo/identity';
import {
  PERSONAL_OTP_RESEND_GAP_MS,
  PERSONAL_OTP_TTL_MS,
  SIGNUP_SMS_SENDER,
  checkTenantSubdomain,
  extractEmailDomain,
  isPersonalOrDisposableDomain,
  normalizeE164,
  normalizeEmail,
  signupPhoneVerifyEnabled,
  BILLING_REGION_IN,
  BILLING_REGION_US,
  maskPhone,
  validateOrganizationDetails,
  type OrganizationDetails,
  type SignupSmsSender,
} from '@aramo/identity-contracts';
import { MAILER_PORT, type MailerPort } from '@aramo/mailer';
import {
  LEGAL_DOCUMENTS,
  LEGAL_DOCUMENT_REGISTRY,
  approvedLegalDocument,
  legalRef,
  type LegalDocumentVersion,
  COMMERCE_PLAN_ACCESS,
  type CommercePlanAccess,
  COMMERCE_LEGAL_ACCEPTANCES,
  type CommerceLegalAcceptances,
  COMMERCE_BILLING_REGIONS,
  type CommerceBillingRegions,
} from '@aramo/commerce-contracts';


// Aramo Sign launch — self-service BUSINESS signup (Journey B; Final
// Implementation Authorization: provisioning integrity). Dark unless
// SIGN_PUBLIC_SIGNUP_ENABLED=1 (public signup activation is separately authorized).
//
//   start    → validate + rate-limit, store sha256(token) only, email the link.
//              Always the same 202 (never reveals whether an address is known).
//              Nothing else is created: no tenant, user or Cognito account
//              exists for an unverified address (no squatting).
//   complete → the link proves the address. CAS-claim the request, then create
//              the BUSINESS tenant ([core, sign]), enroll it in the enforced
//              provider-pin cohort, and create the owner (tenant_owner +
//              tenant_admin — ROLES-1 PR-2 §6) WITHOUT a
//              Cognito user or ExternalIdentity (membership ACTIVE). No temporary
//              password: the owner continues with Google, Microsoft or Apple; the first
//              federation pins the tenant's provider and links the owner
//              (AUTH-SIGNIN-1 R1/R2, Aramo-Sign-Signup-Federated-Owner). The
//              owner has NO send authority until a paid subscription opens.
//   recover  → a retry with the same link resumes: done ⇒ the same answer; a
//              crash after the saga ⇒ the owner's own new tenant is adopted.
// PERSONAL commercial sending stays deferred: personal / disposable addresses
// are refused here (BUSINESS only).
//
// PHONE-AT-SIGNUP-1 (LOCKED) A3 — with SIGN_SIGNUP_PHONE_VERIFY=1 the verify page's "You" step
// asks for the owner's own mobile number (separate from the optional billing phone), then a
// "Verify phone" step (phone/send, phone/verify — the emailed link proves the caller). A number
// SMS can reach must be verified before complete; one it can't is recorded unverified and the
// organization is created (A5; never review). The number lands on the owner's User (A4). The
// codes go through the one sender (sign-service, B1). Off = exactly as before (A8).

export const SIGN_SIGNUP_SYSTEM_ACTOR_ID = '01900000-0000-7000-8000-00000000519e';
export const SIGN_SIGNUP_AUDIT_SOURCE = 'sign.self_service_signup';
// ROLES-1 PR-2 (§6) — the organization roles the signup owner receives.
export const SIGN_SIGNUP_OWNER_ROLE_KEYS = ['tenant_owner', 'tenant_admin'] as const;
const SIGN_CAPABILITIES = ['core', 'sign'] as const;

const LINK_TTL_MS = 24 * 60 * 60 * 1000;
const RESEND_GAP_MS = 60 * 1000;
const MAX_PER_EMAIL_PER_DAY = 5;
const IP_BUDGET_MAX = 10;
const IP_BUDGET_WINDOW_MS = 10 * 60 * 1000;

// Per-IP fixed window (the codebase's rate-limit convention: in-memory, per
// process — correct on the single box; a multi-instance deploy needs a shared
// store). Applied uniformly before any branch.
@Injectable()
export class SignupBudget {
  private readonly windows = new Map<string, { start: number; count: number }>();
  allow(key: string, now: number): boolean {
    const w = this.windows.get(key);
    if (w === undefined || now - w.start >= IP_BUDGET_WINDOW_MS) {
      this.windows.set(key, { start: now, count: 1 });
      return true;
    }
    if (w.count >= IP_BUDGET_MAX) return false;
    w.count += 1;
    return true;
  }
  reset(): void {
    this.windows.clear();
  }
}

export function signupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['SIGN_PUBLIC_SIGNUP_ENABLED'] === '1';
}

export function hashSignupToken(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('base64url');
}

function esc(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Sign Unified Product S-2 — the one Sign base URL (same resolution as libs/sign signBaseUrl,
// kept inline here: org-service imports no Sign-owned lib).
function consoleBase(): string {
  for (const key of ['ARAMO_SIGN_BASE_URL', 'SIGN_WEB_BASE_URL', 'SIGN_SENDER_WEB_BASE_URL']) {
    const v = process.env[key]?.trim();
    if (v !== undefined && v !== '') return v.replace(/\/+$/, '');
  }
  return 'https://sign.aramo.ai';
}

function invalidLink(requestId: string): AramoError {
  // One answer for unknown / expired / superseded / over budget (no oracle).
  return new AramoError('NOT_FOUND', 'This signup link is invalid or has expired', 404, { requestId });
}

function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\s+/g, ' ').trim();
  return t.length === 0 || t.length > max ? null : t;
}

export interface CompleteResult {
  status: 'PROVISIONED' | 'PROVISIONING';
  email: string;
  organization_name: string;
  sign_in_url: string;
  // Federated sign-in entry points (AUTH-SIGNIN-1 `idp` hint) for the done page.
  // Apple Go-Live R-2 / R-3 — Apple too (it matches only when Apple shares the work email).
  sign_in: FederatedSignInLinks;
}

export interface FederatedSignInLinks {
  microsoft: string;
  google: string;
  apple: string;
}

/** The sign host's federated sign-in links (the auth-service login on that host). */
export function federatedSignInLinks(): FederatedSignInLinks {
  const base = consoleBase();
  return {
    microsoft: `${base}/auth/sign/login?idp=microsoft&return_to=%2F`,
    google: `${base}/auth/sign/login?idp=google&return_to=%2F`,
    apple: `${base}/auth/sign/login?idp=apple&return_to=%2F`,
  };
}

@Injectable()
export class SignSignupService {
  private readonly log = new Logger(SignSignupService.name);

  constructor(
    private readonly requests: SignupRequestRepository,
    private readonly identityRepo: IdentityRepository,
    private readonly tenants: TenantRepository,
    private readonly identity: IdentityService,
    private readonly tenantSvc: TenantService,
    @Inject(COMMERCE_PLAN_ACCESS) private readonly entitlements: CommercePlanAccess,
    private readonly idpPolicy: IdentityProviderPolicyService,
    // Sign Signup Amendment A1 (LOCKED) — the US billing-region lock and the
    // signer's authority attestation, written in the provisioning saga.
    private readonly region: OrganizationRegionService,
    @Inject(MAILER_PORT) private readonly mailer: MailerPort,
    private readonly budget: SignupBudget,
    // A1 — signup terms evidence (versioned registry; nothing approved yet).
    @Inject(COMMERCE_LEGAL_ACCEPTANCES) private readonly acceptances: CommerceLegalAcceptances,
    // Domain-Enforcement P3 (LOCKED) — one organization per email domain.
    private readonly domainClaims: DomainClaimService,
    @Optional() @Inject(LEGAL_DOCUMENT_REGISTRY) legal?: readonly LegalDocumentVersion[],
    // India Billing Regions + Razorpay (directive v1.0 §2, §4.9) — the billing region store
    // (commerce-service, signed). Unbound: US only.
    @Optional() @Inject(COMMERCE_BILLING_REGIONS) private readonly billingRegions?: CommerceBillingRegions,
    // SUBDOMAIN-1 (LOCKED) S-4 — the organization's Aramo address (suggestion + live check).
    @Optional() private readonly subdomains?: TenantSubdomainService,
    // PHONE-AT-SIGNUP-1 (LOCKED) B1 — the one sender (bound only while SIGN_SIGNUP_PHONE_VERIFY=1).
    @Optional() @Inject(SIGNUP_SMS_SENDER) private readonly sender?: SignupSmsSender | null,
  ) {
    this.legal = legal ?? LEGAL_DOCUMENTS;
  }

  // ── PHONE-AT-SIGNUP-1 (LOCKED) A3 — the owner's mobile number ───────────────────

  /** A8 — the owner phone step is on (switch on and the one sender bound). */
  ownerPhoneRequired(): boolean {
    return signupPhoneVerifyEnabled() && this.sender !== undefined && this.sender !== null;
  }

  private phoneSender(requestId: string): SignupSmsSender {
    const sender = this.sender;
    if (!signupPhoneVerifyEnabled() || sender === undefined || sender === null) throw new AramoError('NOT_FOUND', 'Not found', 404, { requestId });
    return sender;
  }

  /** B2 — can SMS reach this number? An unknown answer fails closed ("try again"; never skips the step). */
  private async reaches(sender: SignupSmsSender, phone_e164: string, requestId: string): Promise<boolean> {
    try {
      return await sender.reachable(phone_e164);
    } catch (err) {
      this.log.warn(`signup SMS reach check failed: ${(err as Error).message}`);
      throw new AramoError('ESIGN_SEND_UNAVAILABLE', 'We couldn’t check your number right now. Try again in a few minutes.', 503, {
        requestId,
        details: { reason: 'signup_sms_unavailable', retryable: true },
      });
    }
  }

  /**
   * Record the owner's number on the live link and text it a code. Unreachable → sent:false (the
   * number stays unverified; the owner continues, A5). Opted out (STOP) → refused. Not delivered → 503.
   */
  async sendOwnerPhoneCode(input: { token?: unknown; phone?: unknown; ip: string; request_id: string; now?: Date }): Promise<{
    sent: boolean;
    phone_masked: string;
    expires_in_seconds?: number;
    resend_after_seconds?: number;
  }> {
    const now = input.now ?? new Date();
    const rid = input.request_id;
    const sender = this.phoneSender(rid);
    if (!this.budget.allow(`ip:${input.ip}`, now.getTime())) throw invalidLink(rid);
    const row = await this.lookup(input.token, rid, now);
    if (row.status === 'PROVISIONED') throw invalidLink(rid);
    const phone = typeof input.phone === 'string' && input.phone.length <= 32 ? normalizeE164(input.phone) : null;
    if (phone === null) {
      throw new AramoError('VALIDATION_ERROR', 'Enter a valid mobile number.', 400, { requestId: rid, details: { reason: 'invalid_phone', field: 'owner_phone' } });
    }
    if (!(await this.requests.setOwnerPhone(row.id, phone, now))) throw invalidLink(rid);
    const phone_masked = maskPhone(phone);
    if (!(await this.reaches(sender, phone, rid))) return { sent: false, phone_masked };
    const started = await this.requests.startOwnerPhoneCode(row.id, now);
    if (!started.ok) {
      if (started.reason === 'not_open') throw invalidLink(rid);
      throw new AramoError('VALIDATION_ERROR', 'Wait a minute before asking for another code.', 400, { requestId: rid, details: { reason: 'personal_code_rate_limited' } });
    }
    const outcome = await sender.sendCode({ to_e164: phone, code: started.code, ttl_minutes: PERSONAL_OTP_TTL_MS / 60_000, reference: `signup:${row.id}` });
    if (outcome === 'sent') return { sent: true, phone_masked, expires_in_seconds: PERSONAL_OTP_TTL_MS / 1000, resend_after_seconds: PERSONAL_OTP_RESEND_GAP_MS / 1000 };
    if (outcome === 'unreachable') return { sent: false, phone_masked };
    if (outcome === 'opted_out') {
      throw new AramoError('VALIDATION_ERROR', 'This number has turned off texts from Aramo. Reply START to the last text from Aramo, then try again.', 400, {
        requestId: rid,
        details: { reason: 'phone_opted_out', field: 'owner_phone' },
      });
    }
    throw new AramoError('ESIGN_SEND_UNAVAILABLE', 'We couldn’t send the text. Try again in a few minutes.', 503, {
      requestId: rid,
      details: { reason: 'signup_sms_not_sent', retryable: true },
    });
  }

  /** Check the owner's code (5 attempts, 10 minutes). */
  async verifyOwnerPhone(input: { token?: unknown; code?: unknown; ip: string; request_id: string; now?: Date }): Promise<{ verified: true }> {
    const now = input.now ?? new Date();
    const rid = input.request_id;
    this.phoneSender(rid);
    if (!this.budget.allow(`ip:${input.ip}`, now.getTime())) throw invalidLink(rid);
    const row = await this.lookup(input.token, rid, now);
    if (row.status === 'PROVISIONED') throw invalidLink(rid);
    const r = await this.requests.verifyOwnerPhoneCode(row.id, input.code, now);
    if (r.outcome === 'ok') return { verified: true };
    const fail = (reason: string, message: string, extra: Record<string, unknown> = {}) =>
      new AramoError('VALIDATION_ERROR', message, 400, { requestId: rid, details: { reason, ...extra } });
    if (r.outcome === 'mismatch') throw fail('code_invalid', 'This code is not correct.', { attempts_remaining: r.attempts_remaining });
    if (r.outcome === 'exhausted') throw fail('code_attempts_exceeded', 'Too many attempts. Ask for a new code.');
    throw fail('code_expired', 'This code has expired. Ask for a new one.');
  }

  /**
   * A1 at complete — switch on: the owner's number is required, and one SMS can reach must be
   * verified. Returns what is recorded on the owner's User (null while the switch is off).
   */
  private async ownerPhoneAtComplete(row: SignupRequestRow, requestId: string): Promise<{ phone_e164: string; phone_verified_at: Date | null } | null> {
    if (!this.ownerPhoneRequired()) return null;
    const sender = this.phoneSender(requestId);
    if (row.owner_phone_e164 === null) {
      throw new AramoError('VALIDATION_ERROR', 'Enter your mobile number.', 400, { requestId, details: { reason: 'owner_phone_required', field: 'owner_phone' } });
    }
    if (row.phone_verified_at === null && (await this.reaches(sender, row.owner_phone_e164, requestId))) {
      throw new AramoError('VALIDATION_ERROR', 'Verify your mobile number to continue.', 400, { requestId, details: { reason: 'phone_not_verified', field: 'owner_phone' } });
    }
    return { phone_e164: row.owner_phone_e164, phone_verified_at: row.phone_verified_at };
  }

  /** A4 — the number on the owner's User. Logged, never undoes the organization. */
  private async recordOwnerPhone(user_id: string, phone: { phone_e164: string; phone_verified_at: Date | null } | null): Promise<void> {
    if (phone === null) return;
    try {
      await this.identityRepo.recordUserPhone({ user_id, ...phone });
    } catch (err) {
      this.log.error(`owner phone not recorded for ${user_id}: ${(err as Error).message}`);
    }
  }

  /**
   * India Billing §2 — Business signup accepts a non-US country whose billing region is ON with its
   * Business switch ON (India only, and only once an operator has switched it ON). Fail closed. The
   * gateway configured-check is the checkout's (this process does not hold the gateway credentials).
   */
  /** A1 §2.5 — hold the profile to its region (the US exactly as before; India once open). */
  private async holdRegion(tenant_id: string, country: string): Promise<void> {
    if (country === BILLING_REGION_US) await this.region.lockUs(tenant_id);
    else await this.region.lock(tenant_id, country);
  }

  private async businessSignupOpen(country: string): Promise<boolean> {
    if (country === BILLING_REGION_US || this.billingRegions === undefined || this.billingRegions === null) return false;
    try {
      const region = await this.billingRegions.get(country);
      return region !== null && region.enabled && region.business_web_enabled;
    } catch (e) {
      this.log.warn(`billing region lookup failed for ${country}: ${e instanceof Error ? e.name : 'error'}`);
      return false;
    }
  }

  private readonly legal: readonly LegalDocumentVersion[];

  /** The terms a signup must accept — null while no version is APPROVED (no unapproved terms are ever presented). */
  currentTerms(now: Date = new Date()): { version: string; url: string } | null {
    const t = approvedLegalDocument('sign.terms_of_service', this.legal, now);
    return t === null || t.url === null ? null : { version: t.version, url: t.url };
  }

  async start(input: { email?: unknown; organization_name?: unknown; display_name?: unknown; accept_terms?: unknown; ip: string; request_id: string; now?: Date }): Promise<void> {
    const now = input.now ?? new Date();
    const email = cleanText(input.email, 254);
    const organization_name = cleanText(input.organization_name, 100);
    const display_name = input.display_name === undefined || input.display_name === null || input.display_name === '' ? null : cleanText(input.display_name, 100);
    if (email === null || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || organization_name === null || organization_name.length < 2 || (input.display_name && display_name === null)) {
      throw new AramoError('VALIDATION_ERROR', 'Enter your work email, your organization name and your name', 400, { requestId: input.request_id });
    }
    const terms = approvedLegalDocument('sign.terms_of_service', this.legal, now);
    const terms_ref = terms === null ? null : legalRef(terms);
    if (terms !== null && input.accept_terms !== true) {
      throw new AramoError('VALIDATION_ERROR', 'Accept the terms to continue', 400, { requestId: input.request_id, details: { reason: 'terms_not_accepted' } });
    }
    const normalized = normalizeEmail(email);
    // BUSINESS only: a personal / disposable address is a form error (this says
    // nothing about whether the address has an account).
    if (isPersonalOrDisposableDomain(extractEmailDomain(normalized))) {
      throw new AramoError('VALIDATION_ERROR', 'Use your work email address', 400, { requestId: input.request_id, details: { reason: 'business_email_required' } });
    }
    // Everything below answers the same 202, whatever happens.
    if (!this.budget.allow(`ip:${input.ip}`, now.getTime())) return;
    const latest = await this.requests.latestForEmail(normalized);
    if (latest !== null && now.getTime() - latest.created_at.getTime() < RESEND_GAP_MS) return;
    if ((await this.requests.countSince(normalized, new Date(now.getTime() - LINK_TTL_MS))) >= MAX_PER_EMAIL_PER_DAY) return;

    const existing = await this.identity.findUserByEmail(normalized);
    if (existing !== null) {
      await this.send(normalized, 'You already have an Aramo account', [
        'Someone (hopefully you) tried to create a new Aramo Sign organization with this email address.',
        'This address already belongs to an Aramo account, so no new organization was created. Sign in instead.',
      ], { label: 'Sign in to Aramo Sign', href: `${consoleBase()}/login` });
      return;
    }

    // Domain-Enforcement P3 (LOCKED) §3 — the address's domain already belongs to
    // an organization on Aramo: no request row, the same 202, and an email that
    // points the person to their administrator (non-enumerating).
    if (await this.domainClaims.isDomainHeld(extractEmailDomain(normalized), now)) {
      await this.send(normalized, 'Your organization already uses Aramo', [
        'Someone (hopefully you) tried to create a new Aramo Sign organization for this email address.',
        'Your organization already has an Aramo account, so no new organization was created. Ask your organization\u2019s Aramo administrator to invite you.',
      ], { label: 'Sign in to Aramo Sign', href: `${consoleBase()}/login` });
      return;
    }

    const raw = randomBytes(32).toString('base64url');
    await this.requests.create({
      email: normalized,
      organization_name,
      display_name,
      token_hash: hashSignupToken(raw),
      expires_at: new Date(now.getTime() + LINK_TTL_MS),
      terms_ref,
      now,
    });
    // The token travels in the URL fragment: it never reaches a server log or a
    // Referer header; the page posts it to complete.
    await this.send(normalized, 'Confirm your email to create your Aramo Sign organization', [
      `Confirm this address to create ${organization_name} on Aramo Sign.`,
      'The link works for 24 hours. If you didn’t ask for this, ignore this email — nothing has been created.',
    ], { label: 'Confirm and create organization', href: `${consoleBase()}/signup/verify#token=${raw}` });
  }

  /** What the verify page shows before the owner confirms (no state change). */
  async preview(
    token: unknown,
    requestId: string,
    now: Date = new Date(),
  ): Promise<{
    email: string;
    organization_name: string;
    display_name: string | null;
    status: string;
    suggested_subdomain: string | null;
    owner_phone_required: boolean;
  }> {
    const row = await this.lookup(token, requestId, now);
    const provisioned = row.status === 'PROVISIONED';
    // SUBDOMAIN-1 S-4 — the work-email domain's name when it is available (never the organization name).
    const suggested_subdomain = provisioned || this.subdomains === undefined ? null : await this.subdomains.suggestionFor(row.email, null, now);
    return {
      email: row.email,
      organization_name: row.organization_name,
      display_name: row.display_name,
      status: provisioned ? 'PROVISIONED' : 'READY',
      suggested_subdomain,
      // PHONE-AT-SIGNUP-1 A3 — the "You" step asks for the owner's mobile number and its code.
      owner_phone_required: this.ownerPhoneRequired(),
    };
  }

  /** SUBDOMAIN-1 S-4 — the live availability check on the verify page (live, unprovisioned link only). */
  async checkSubdomain(token: unknown, subdomain: unknown, requestId: string, now: Date = new Date()): Promise<SubdomainAvailability> {
    await this.assertLiveLink(token, requestId, now);
    if (typeof subdomain !== 'string' || subdomain.length > 100) throw subdomainError('invalid_characters', requestId);
    if (this.subdomains === undefined) {
      const format = checkTenantSubdomain(subdomain);
      return { subdomain: format.subdomain, available: format.ok, reason: format.ok ? null : format.reason };
    }
    return this.subdomains.availability(subdomain, null, now);
  }

  /** A1 §2.3 — the verify page may only use address search with a live, unprovisioned link. */
  async assertLiveLink(token: unknown, requestId: string, now: Date = new Date()): Promise<void> {
    const row = await this.lookup(token, requestId, now);
    if (row.status === 'PROVISIONED') throw invalidLink(requestId);
  }

  async complete(input: { token?: unknown; organization_name?: unknown; organization?: unknown; subdomain?: unknown; ip: string; request_id: string; now?: Date }): Promise<CompleteResult> {
    const now = input.now ?? new Date();
    if (!this.budget.allow(`ip:${input.ip}`, now.getTime())) throw invalidLink(input.request_id);
    const row = await this.lookup(input.token, input.request_id, now);
    const signInUrl = `${consoleBase()}/login`;
    const sign_in = federatedSignInLinks();
    if (row.status === 'PROVISIONED') {
      return { status: 'PROVISIONED', email: row.email, organization_name: row.organization_name, sign_in_url: signInUrl, sign_in };
    }
    // Sign Signup Amendment A1 (LOCKED) §2 — the organization details and the
    // signer's authority attestation are required, and validated (US only:
    // 50 states + DC), BEFORE anything is claimed or created.
    // India Billing §2 — a non-US country only while its region sells to BUSINESS (US rules unchanged).
    const requested = typeof (input.organization as { country_code?: unknown } | null)?.country_code === 'string' ? String((input.organization as { country_code: string }).country_code).trim().toUpperCase() : BILLING_REGION_US;
    const open = requested === BILLING_REGION_IN ? await this.businessSignupOpen(requested) : false;
    const organization = validateOrganizationDetails(input.organization, input.request_id, (c) => c === requested && open);
    if ((input.organization as { authority_attested?: unknown }).authority_attested !== true) {
      throw new AramoError('VALIDATION_ERROR', 'Confirm that you are authorized to act for the organization', 400, {
        requestId: input.request_id,
        details: { reason: 'authority_attestation_required', field: 'authority_attested' },
      });
    }
    const rename = input.organization_name === undefined ? null : cleanText(input.organization_name, 100);
    if (input.organization_name !== undefined && (rename === null || rename.length < 2)) {
      throw new AramoError('VALIDATION_ERROR', 'Enter an organization name', 400, { requestId: input.request_id });
    }
    const organization_name = rename ?? row.organization_name;
    // SUBDOMAIN-1 (LOCKED) S-4 — the organization's Aramo address. The chosen one is
    // format-checked here (before anything is claimed); availability is checked again
    // by provisioning (TenantService.provisionTenant), where a taken address is a 409.
    // Absent (an older client): the work-email domain's name when it is available,
    // else none (the owner chooses later in Settings). Never the organization name.
    let subdomain: string | undefined;
    if (input.subdomain !== undefined && input.subdomain !== null) {
      const format = typeof input.subdomain === 'string' && input.subdomain.length <= 100 ? checkTenantSubdomain(input.subdomain) : null;
      if (format === null) throw subdomainError('invalid_characters', input.request_id);
      if (!format.ok) throw subdomainError(format.reason, input.request_id);
      subdomain = format.subdomain;
    } else if (this.subdomains !== undefined) {
      subdomain = (await this.subdomains.suggestionFor(row.email, null, now)) ?? undefined;
    }
    // PHONE-AT-SIGNUP-1 (LOCKED) A1 / A3 — before anything is claimed or created.
    const ownerPhone = await this.ownerPhoneAtComplete(row, input.request_id);
    if (!(await this.requests.claim(row.id, now))) {
      return { status: 'PROVISIONING', email: row.email, organization_name, sign_in_url: signInUrl, sign_in };
    }

    // Domain-Enforcement P3 §3 — adopting this request's own crashed attempt
    // comes FIRST (its tenant already holds the domain, so the domain pre-check
    // below would otherwise refuse the owner's own organization).
    const adoptedFirst = await this.adopt(row, organization_name);
    if (adoptedFirst !== null) {
      await this.finishAdopted(row, adoptedFirst, organization, input.ip, now);
      await this.recordOwnerPhone(adoptedFirst.user_id, ownerPhone);
      return { status: 'PROVISIONED', email: row.email, organization_name, sign_in_url: signInUrl, sign_in };
    }

    try {
      const res = await this.provisionFederatedOwner({
        name: organization_name,
        owner_email: row.email,
        owner_display_name: row.display_name,
        request_id: input.request_id,
        organization,
        signup_request_id: row.id,
        ip: input.ip,
        at: now,
        ...(subdomain === undefined ? {} : { subdomain }),
      });
      await this.requests.markProvisioned(row.id, res.tenant_id, res.owner_user_id, new Date());
      await this.recordSignupTerms(row, res.tenant_id, res.owner_user_id);
      await this.recordOwnerPhone(res.owner_user_id, ownerPhone);
      this.log.log(`self-service signup provisioned tenant ${res.tenant_id}`);
      await this.sendReady(row.email, organization_name, sign_in);
      return { status: 'PROVISIONED', email: row.email, organization_name, sign_in_url: signInUrl, sign_in };
    } catch (err) {
      const code = err instanceof AramoError ? err.code : 'INTERNAL_ERROR';
      if (code === 'EMAIL_UNAVAILABLE' || code === 'TENANT_ALREADY_EXISTS') {
        // A previous attempt may have finished the saga and died before recording
        // it (the saga's name / email pre-checks then refuse): adopt the tenant
        // only if it is this request's own (created after it, with this name,
        // owned by this address as its only membership).
        const adopted = await this.adopt(row, organization_name);
        if (adopted !== null) {
          await this.finishAdopted(row, adopted, organization, input.ip, now);
          await this.recordOwnerPhone(adopted.user_id, ownerPhone);
          return { status: 'PROVISIONED', email: row.email, organization_name, sign_in_url: signInUrl, sign_in };
        }
      }
      await this.requests.markFailed(row.id, code, new Date());
      if (code === 'TENANT_ALREADY_EXISTS') {
        throw new AramoError('TENANT_ALREADY_EXISTS', 'An organization with this name already exists on Aramo. Choose another name.', 409, {
          requestId: input.request_id,
          details: { reason: 'organization_name_taken' },
        });
      }
      if (code === 'TENANT_DOMAIN_UNAVAILABLE') {
        // P3 §3 — another organization already holds this email domain.
        throw new AramoError('TENANT_DOMAIN_UNAVAILABLE', 'Your organization already uses Aramo. Ask your administrator to invite you.', 409, {
          requestId: input.request_id,
          details: { reason: 'organization_domain_taken' },
        });
      }
      if (code === 'TENANT_SUBDOMAIN_UNAVAILABLE') throw err; // S-4 — back to the address field (409); the link can be retried.
      if (code === 'EMAIL_UNAVAILABLE') {
        throw new AramoError('EMAIL_UNAVAILABLE', 'This email address already belongs to an Aramo account. Sign in instead.', 409, { requestId: input.request_id });
      }
      if (code === 'VALIDATION_ERROR') throw err;
      this.log.error(`self-service signup failed (${code}): ${(err as Error).message}`);
      throw new AramoError('INTERNAL_ERROR', 'We couldn’t finish creating your organization. Try the link again in a minute.', 500, {
        requestId: input.request_id,
        details: { retryable: true },
      });
    }
  }

  /**
   * Cognito-free provisioning of a Sign Business tenant and its owner. Order:
   * tenant → enforced-pin enrollment (so the tenant never exists without its
   * pin rule) → capabilities → owner (tenant_owner + tenant_admin — ROLES-1 PR-2 §6;
   * formerly org_admin — ACTIVE, no ExternalIdentity).
   * A failure after the tenant exists soft-disables it (inert), as the
   * platform saga does; the request is marked FAILED and can be retried.
   */
  private async provisionFederatedOwner(args: {
    name: string;
    owner_email: string;
    owner_display_name: string | null;
    request_id: string;
    organization: OrganizationDetails;
    signup_request_id: string;
    ip: string;
    at: Date;
    subdomain?: string;
  }): Promise<{ tenant_id: string; owner_user_id: string }> {
    // Pre-checks before any write (same refusals as the platform saga).
    if ((await this.tenantSvc.findByNameCaseInsensitive(args.name)) !== null) {
      throw new AramoError('TENANT_ALREADY_EXISTS', 'A tenant with this name already exists', 409, { requestId: args.request_id });
    }
    if ((await this.identity.findUserByEmail(normalizeEmail(args.owner_email))) !== null) {
      throw new AramoError('EMAIL_UNAVAILABLE', 'This email address is not available', 409, { requestId: args.request_id, details: {} });
    }
    // Domain-Enforcement P3 §3 — pre-check order name → email → domain.
    if (await this.domainClaims.isDomainHeld(extractEmailDomain(args.owner_email), args.at)) {
      throw domainUnavailableError(args.request_id);
    }
    // ROLES-1 PR-2 (Directive v1.0 LOCKED §6; Conforming Amendment 5) — the signup
    // owner receives the organization roles tenant_owner + tenant_admin.
    const role_ids = await this.identity.resolveRoleIdsByKeys([...SIGN_SIGNUP_OWNER_ROLE_KEYS]);
    const tenant = await this.tenantSvc.provisionTenant({
      name: args.name,
      owner_email: args.owner_email,
      actor_user_id: SIGN_SIGNUP_SYSTEM_ACTOR_ID,
      invitation_sent: false,
      kind: 'BUSINESS',
      audit_source: SIGN_SIGNUP_AUDIT_SOURCE,
      actor_type: 'system',
      // A1 §2.2 — the organization profile, in the same insert as the tenant.
      profile: profileFields(args.organization),
      // SUBDOMAIN-1 S-4 — the organization's Aramo address (validated + checked there).
      ...(args.subdomain === undefined ? {} : { slug: args.subdomain }),
    });
    const disable = async (reason: string) => {
      await this.tenantSvc
        .deactivateTenant({ tenant_id: tenant.id, actor_user_id: SIGN_SIGNUP_SYSTEM_ACTOR_ID, reason, actor_type: 'system' })
        .catch((e: unknown) => this.log.error(`soft-disable of ${tenant.id} failed: ${(e as Error).message}`));
    };
    try {
      await this.idpPolicy.enrollEnforcedTenant(tenant.id);
      // CCP-A7 / Conv. C-20 — the signup grant is NOT a commercial grant (provenance SIGNUP).
      await this.entitlements.grantCapabilities({ tenant_id: tenant.id, capabilities: [...SIGN_CAPABILITIES], granted_source: 'SIGNUP', granted_by: SIGN_SIGNUP_SYSTEM_ACTOR_ID });
      const owner = await this.identity.createFederatedOwnerNoSub({
        email: args.owner_email,
        display_name: args.owner_display_name,
        tenant_id: tenant.id,
        role_keys: [...SIGN_SIGNUP_OWNER_ROLE_KEYS],
        role_ids,
        actor_user_id: SIGN_SIGNUP_SYSTEM_ACTOR_ID,
        request_id: args.request_id,
        // ROLES-1 PR-1/PR-2 (§4.2) — a system provisioning path may grant tenant_owner.
        owner_role_authority: 'system',
      });
      // A1 §2.4/§2.5 — hold the profile to the US; record the signer's attestation.
      await this.holdRegion(tenant.id, args.organization.country_code);
      await this.region.recordAttestation(this.attestationFor(tenant.id, args.signup_request_id, args.owner_email, args.organization, args.ip, args.at));
      return { tenant_id: tenant.id, owner_user_id: owner.user.id };
    } catch (err) {
      await disable('sign_signup_provisioning_failed');
      throw err;
    }
  }

  /** Finish an adopted (crashed) attempt: its lock, attestation, request and terms (all idempotent). */
  private async finishAdopted(
    row: { id: string; email: string; terms_ref: string | null; created_at: Date },
    adopted: { tenant_id: string; user_id: string },
    organization: OrganizationDetails,
    ip: string,
    now: Date,
  ): Promise<void> {
    // The crashed attempt wrote the profile in the tenant insert; make sure
    // its lock and attestation exist too (both idempotent).
    await this.holdRegion(adopted.tenant_id, organization.country_code);
    await this.region.recordAttestation(this.attestationFor(adopted.tenant_id, row.id, row.email, organization, ip, now));
    await this.requests.markProvisioned(row.id, adopted.tenant_id, adopted.user_id, new Date());
    await this.recordSignupTerms(row, adopted.tenant_id, adopted.user_id);
  }

  private attestationFor(tenant_id: string, signup_request_id: string, email: string, o: OrganizationDetails, ip: string, at: Date) {
    return {
      tenant_id,
      signup_request_id,
      signer_email: email,
      signer_name: o.primary_contact_name,
      signer_title: o.signer_title,
      organization_legal_name: o.legal_name,
      ip: ip === 'unknown' ? null : ip,
      attested_at: at,
    };
  }

  private async sendReady(to: string, organization_name: string, links: FederatedSignInLinks): Promise<void> {
    await this.send(
      to,
      'Your Aramo Sign organization is ready',
      [
        `${organization_name} is set up on Aramo Sign.`,
        // Apple Go-Live R-3 / R-13 — Apple signs in only when it shares this work email address.
        'Sign in with the Microsoft, Google or Apple account for this work email address. With Apple, choose Share My Email. The provider you sign in with first becomes your organization\u2019s sign-in provider.',
        `Continue with Google: ${links.google}`,
        `Continue with Apple: ${links.apple}`,
        'After you sign in, choose a plan to start sending documents.',
      ],
      { label: 'Continue with Microsoft', href: links.microsoft },
    );
  }

  // A1 — the accepted terms version (stored on the request at start) becomes an
  // acceptance record for the new tenant. Failure is logged, never undoes the
  // tenant (the request row keeps terms_ref as the primary evidence).
  private async recordSignupTerms(row: { id: string; email: string; terms_ref: string | null; created_at: Date }, tenant_id: string, user_id: string): Promise<void> {
    if (row.terms_ref === null) return;
    const doc = this.legal.find((d) => legalRef(d) === row.terms_ref);
    if (doc === undefined) {
      this.log.warn(`signup ${row.id}: accepted terms ${row.terms_ref} not in the registry`);
      return;
    }
    try {
      await this.acceptances.record({ document: doc, context: 'SIGNUP', context_ref: row.id, tenant_id, user_id, subject_email: row.email, accepted_at: row.created_at });
    } catch (err) {
      this.log.error(`signup ${row.id}: terms acceptance not recorded: ${(err as Error).message}`);
    }
  }

  private async lookup(token: unknown, requestId: string, now: Date) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 200) throw invalidLink(requestId);
    const row = await this.requests.findByTokenHash(hashSignupToken(token));
    if (row === null || row.status === 'SUPERSEDED') throw invalidLink(requestId);
    if (row.status !== 'PROVISIONED' && row.expires_at.getTime() <= now.getTime()) throw invalidLink(requestId);
    return row;
  }

  private async adopt(row: { email: string; created_at: Date }, organization_name: string): Promise<{ tenant_id: string; user_id: string } | null> {
    const user = await this.identity.findUserByEmail(row.email);
    if (user === null) return null;
    const tenantIds = await this.identityRepo.findMembershipTenantIdsForUser(user.id);
    if (tenantIds.length !== 1) return null;
    const tenant_id = tenantIds[0]!;
    // The saga's owner role (tenant_owner — ROLES-1 PR-2; a pre-ROLES-1 org_admin owner
    // was renamed tenant_admin and granted tenant_owner by the §5.2 step 4
    // reconciliation), on this address's membership.
    const membership = await this.identityRepo.findMembership({ user_id: user.id, tenant_id });
    if (membership === null || !(await this.identity.findRoleKeysForMembership(membership.id)).includes('tenant_owner')) return null;
    const tenant = await this.tenants.findById(tenant_id);
    if (tenant === null || tenant.name.toLowerCase() !== organization_name.toLowerCase() || new Date(tenant.created_at).getTime() < row.created_at.getTime()) return null;
    // Domain-Enforcement P3 §3 — only a live organization is adopted: active,
    // and still holding its domain claim (a soft-disabled attempt is not).
    if (!tenant.is_active) return null;
    const claim = await this.domainClaims.claimOf(tenant.id);
    if (claim === null || (claim.claim !== 'PROVISIONAL' && claim.claim !== 'AUTHORITATIVE')) return null;
    return { tenant_id: tenant.id, user_id: user.id };
  }

  private async send(to: string, subject: string, lines: string[], action: { label: string; href: string }): Promise<void> {
    const html = [
      '<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#111827">',
      '<div style="font-weight:700;font-size:18px;margin-bottom:16px">Aramo Sign</div>',
      ...lines.map((l) => `<p style="line-height:1.5">${esc(l)}</p>`),
      `<p style="margin:24px 0"><a href="${esc(action.href)}" style="background:#2563eb;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none">${esc(action.label)}</a></p>`,
      '</div>',
    ].join('');
    try {
      await this.mailer.send({ to, subject, html, text: `${lines.join('\n\n')}\n\n${action.label}: ${action.href}` });
    } catch (err) {
      // The start answer stays the same; the person can ask again after the gap.
      this.log.error(`signup email failed: ${(err as Error).message}`);
    }
  }
}

/** A1 §2.2 — the validated details as tenant profile columns. */
export function profileFields(o: OrganizationDetails): Record<string, string | null> {
  return {
    legal_name: o.legal_name,
    address_line1: o.address_line1,
    address_line2: o.address_line2,
    city: o.city,
    state_province: o.state_province,
    postal_code: o.postal_code,
    country_code: o.country_code,
    primary_contact_name: o.primary_contact_name,
    primary_contact_email: o.primary_contact_email,
    primary_contact_phone: o.primary_contact_phone,
    tax_id: o.tax_id,
    registration_number: o.registration_number,
  };
}

import { Inject, Injectable, Optional } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import type { AuthContextType } from '@aramo/auth';
import { AUTH_SIGN_IN_LINKS, type AuthSignInLinks } from '@aramo/auth-connections';
import { normalizeIdp } from '@aramo/identity-contracts';
import { ESIGN_SCOPE, type TenantDto } from '@aramo/identity-contracts';
import { ORG_IDENTITY_DIRECTORY, type OrgIdentityDirectory } from '@aramo/org-connections';
import { ORG_USER_DISPLAY_NAME_READER, type OrgUserDisplayNameReader } from '@aramo/template-fill';
import { COMMERCE_TEMPLATE_PLANS, type CommerceTemplatePlans } from '@aramo/commerce-contracts';

import { PersonalSendGate } from '../personal/personal-send.gate.js';
import {
  SIGN_CUSTOM_ROLES_FEATURE,
  SIGN_ACCESS_CODE_FEATURE,
  SIGN_DELEGATE_SIGNING_FEATURE,
  SIGN_IN_PERSON_SIGNING_FEATURE,
  SIGN_ID_VERIFICATION_FEATURE,
  SIGN_INDIA_ESTAMP_FEATURE,
  SIGN_KBA_FEATURE,
  SIGN_QES_FEATURE,
  SIGN_REPORTS_FEATURE,
  SIGN_FORMS_FEATURE,
  SIGN_SMS_DELIVERY_FEATURE,
  SIGN_SMS_OTP_FEATURE,
  SIGN_EMAIL_OTP_FEATURE,
  SIGN_TEMPLATES_FEATURE,
  SIGN_WHATSAPP_DELIVERY_FEATURE,
  SIGN_WITNESS_SIGNING_FEATURE,
  SignFeatureGate,
} from '../sign-feature.gate.js';
import { offeredCloudProviders } from '../cloud-storage/cloud-storage.config.js';
import { SignPaymentsGate } from '../payments/sign-payments.gate.js';
import { WORD_CONVERSION_PORT, type WordConversionPort } from '../word-conversion/word-conversion.port.js';
import { SignWhatsappPlanGate } from '../messaging/whatsapp-plan.gate.js';
import { SignSmsPolicy } from '../messaging/sms-policy.service.js';
import { activeRoleKeysOf, signTenantById, type SignTenant } from '../org-directory/sign-org-directory.js';

import { ESIGN_CREATE_SCOPE, ESIGN_READ_SCOPE, ESIGN_SEND_SCOPE, authorRefusal, personalSendingNotEnabled as personalSendingRefusal, refusalError } from './envelope-actions.js';
import { templateAuthority, templateGrantsOf, templatePlanOf, type TemplatePlan } from './template-authority.js';
import { SIGNING_LINK_VALID_DAYS } from './envelope-contracts.js';

// PX-1 — the authenticated sender's context, resolved ENTIRELY server-side from
// the verified auth context (Lead Host & Workspace Ruling v1.0): tenant identity,
// tenant kind, workspace, and action authority never come from the URL path.
//
//   BUSINESS tenant → workspace `sign`     (esign.aramo.ai/sign/)
//   PERSONAL tenant → workspace `personal` (esign.aramo.ai/personal/)
//
// PERSONAL sending is NOT enabled (ruling): a PERSONAL tenant may read its own
// envelopes but every authoring / lifecycle write is refused here, on the
// backend, regardless of the scopes the principal holds.
//
// Aramo-Sign-Personal-Free-Launch-Directive-v1_1-LOCKED §4 / §10 — lifted ONLY for
// a bound (ACTIVE) PERSONAL tenant while SIGN_PERSONAL_SIGNUP_MODE is not `off`;
// the send itself then passes the Personal sending gate (PersonalSendGate). With
// the mode off (the shipped default) the refusal is exactly the one above.

// Client Rule Consolidation C1 — the scope names live with the envelope action rules.
export { ESIGN_CREATE_SCOPE, ESIGN_READ_SCOPE, ESIGN_SEND_SCOPE } from './envelope-actions.js';
// DOC-TEMPLATE-LIB-1 T-5 — the Documents-owned template "use" permission Sign checks.
export const DOCUMENT_TEMPLATE_READ_SCOPE = 'document_template:read';

export type SenderWorkspace = 'sign' | 'personal';
// Apple Go-Live W1 — `apple` (Sign in with Apple) joins the recorded providers.
export type SignInProvider = 'google' | 'microsoft' | 'apple';

export interface SenderContextView {
  // Sign Mobile B-11 — identity_provider: the federated provider the user signs in
  // with ('google' | 'microsoft' | 'apple'), for "Signed in with Google/Microsoft/Apple"; null when
  // not recorded (a legacy link) or not one provider.
  user: { id: string; email: string | null; display_name: string | null; identity_provider: SignInProvider | null };
  tenant: { id: string; name: string; kind: string };
  workspace: SenderWorkspace;
  // Sign Unified Product S-1 — the caller's effective Sign permissions (the UI
  // shows only what these allow; sign-service enforces every one server-side).
  permissions: {
    read: boolean;
    read_all: boolean;
    create: boolean;
    send: boolean;
    manage_all: boolean;
    contacts: boolean;
    members: boolean;
    billing: boolean;
    // DOC-TEMPLATE-LIB-1 T-5 — document_template:read (start envelopes from templates).
    templates: boolean;
    // Feature-Parity §1.13 — sign:report:read (organization reports; BUSINESS only).
    reports: boolean;
  };
  // DOC-TEMPLATE-LIB-1 T-5 — plan capabilities by launch availability (sign.templates).
  // M-A5 §3.7 — sign.in_person_signing (hosted signing).
  // Feature-Parity §1.16 / §1.19 (Amendment A1) — qes, india_estamp (false until flipped).
  // Sign 1.14 — payments: sign.payments available, Connect configured and the plan entitled.
  // Sign Feature-Parity §1.21 — sign.custom_roles launch availability (BUSINESS only).
  // Feature-Parity directive §1.17 / §1.9 — witness and delegate signing (BUSINESS tenants,
  // the B+ plans) and the per-recipient access code (every plan), by launch availability.
  // Feature-Parity §1.13 — sign.reports (organization reports; BUSINESS only).
  // Consolidated Directive v1.0 B2 — the sender's per-recipient choices: SMS / WhatsApp
  // delivery and the SMS one-time code (launch availability only, as the messaging routes
  // check), government-ID verification and KBA (BUSINESS only, as the recipients PUT checks).
  features: {
    templates: boolean;
    in_person_signing: boolean;
    witness_signing: boolean;
    delegate_signing: boolean;
    access_code: boolean;
    sms_delivery: boolean;
    whatsapp_delivery: boolean;
    sms_otp: boolean;
    email_otp: boolean;
    id_verification: boolean;
    kba: boolean;
    custom_roles: boolean;
    payments: boolean;
    qes: boolean;
    india_estamp: boolean;
    reports: boolean;
    // FORMS-1 R-9 — sign.forms launched AND a plan that includes templates (Business or paid
    // Personal; never Free) AND the caller may use templates, create and send.
    forms: boolean;
  };
  // True only for a BUSINESS tenant whose principal holds create + send.
  can_send: boolean;
  // Personal Free v1.1 — true only for a bound PERSONAL tenant while Personal
  // sending is switched on (SIGN_PERSONAL_SIGNUP_MODE not `off`).
  personal_sending_enabled: boolean;
  // The tenant host's Organization administration (shared authority for the
  // tenant profile and users), or null when the tenant has no host label.
  organization_url: string | null;
  // ORG-UX-1 (Directive v1.0 LOCKED §4.3/§6, Lead Correction A) — the caller holds an
  // organization role (tenant_owner / tenant_admin) in this BUSINESS tenant: the ONLY
  // principals Organization → Users & product access lets assign roles. Role-based,
  // never derived from scope possession. Navigation only (Org enforces every command).
  org_admin: boolean;
  // P0-HONESTY-1 H-1 — how long a recipient's secure link stays valid (Settings → Security).
  signing_link_valid_days: number;
  // ORG-UX-1 §6 — Organization → Users & product access, or null (no host label / personal).
  organization_roles_url: string | null;
  // SUBDOMAIN-1 (LOCKED) S-6 — the caller holds tenant_owner in this BUSINESS tenant
  // (read live), and the organization has no Aramo address yet.
  organization_owner: boolean;
  organization_address_needed: boolean;
  // The tenant host's App Home (account preferences live there), or null.
  app_home_url: string | null;
  // Aramo-Sign-Mobile-Amendment-M-A8 §2.1 — true only for the tenant_owner of a PERSONAL
  // tenant (read live from the active membership). Every other subject is a Business
  // user: organization-managed, offered privacy requests but no self-service delete.
  personal_account_owner: boolean;
  // TEMPLATE-PRODUCT-1 §8.1 — the plan side of templates (Catalog v2 P-6: FREE_PLAN never has
  // templates; the page shows an upgrade prompt); null when it was not read (templates not
  // available, or no plan reader in this composition).
  template_plan: TemplatePlan | null;
  // TEMPLATE-PRODUCT-1 §8.2 — a PERSONAL account's own template Studio in Aramo Sign (the owner
  // holds author + approve). Always false for BUSINESS (Org Home owns organization templates).
  template_studio: boolean;
  // TEMPLATE-PRODUCT-1 §8.5 — "Use as it is" (adopt + approve the unchanged copy): the person
  // holds document_template:manage (a Personal owner; a Business tenant_owner / tenant_admin).
  template_use_as_is: boolean;
  // M-A13 R-4 — the sender upload accepts .docx / .doc (converted to PDF on the server). False
  // unless SIGN_WORD_CONVERSION_ENABLED=1 and a converter is configured.
  word_conversion_enabled: boolean;
  // SIGN-FREE-PARITY-1 S6 (FP-R7) — the cloud storage providers offered for import and export
  // (every plan): launch key AVAILABLE, the provider's OAuth app configured and the token key
  // set. Empty while dark: the web and the app show no cloud storage button.
  cloud_storage: Array<'google_drive' | 'onedrive' | 'dropbox' | 'box'>;
  // SMS-CONSENT-1 R-2 — required: a text feature (sign.sms_delivery / sign.sms_otp) is launched and in
  // the plan, so the organization's certification would turn it on; certified: the organization has a
  // current certification. features.sms_delivery / sms_otp are true only when both hold.
  sms_certification: { required: boolean; certified: boolean };
}

// A Personal account's workspace label, shown wherever the Sign apps name the
// "organization": the owner's own name, never the tenant's stored handle (which
// carries an id fragment for uniqueness, e.g. "Jane Doe (Personal 88df9551)").
// Display only — the stored tenant name is unchanged.
export function personalWorkspaceLabel(display_name: string | null | undefined): string {
  const name = (display_name ?? '').trim();
  return name.length > 0 ? `${name} — Personal` : 'Personal';
}

@Injectable()
export class SenderContextService {
  constructor(
    // D-7(b) R-3 — the tenant, the user and the membership's role keys and scopes come from org-service's
    // read contracts (tenants/by-id, users/by-id, memberships), signed as `sign`, fail closed.
    @Inject(ORG_IDENTITY_DIRECTORY) private readonly org: OrgIdentityDirectory,
    // Documents Amendment A3 (LOCKED) A3-9 / D-8 — the Personal workspace label's name comes from
    // org-service's user display-name operation (aramo-org-s2s-v2, fail closed).
    @Inject(ORG_USER_DISPLAY_NAME_READER) private readonly users: OrgUserDisplayNameReader,
    // DOC-TEMPLATE-LIB-1 T-5 — optional so existing compositions/tests keep working; absent
    // ⇒ the production registry (sign.templates NOT_AVAILABLE until activation).
    @Optional() private readonly features?: SignFeatureGate,
    // Personal Free v1.1 — optional so existing compositions/tests keep working;
    // absent ⇒ Personal authoring stays refused (today's behaviour).
    @Optional() private readonly personal?: PersonalSendGate,
    // Sign Mobile B-11 — the provider recorded for the user's sign-in link. D-7(b) R-2 (S3b): the recorded
    // providers are auth-service's sign-in link data, read through its signed contract (aramo-auth-s2s-v1 as
    // `sign`); the tenant's pin comes from org-service's tenants/idp-policy read (ORG_IDENTITY_DIRECTORY).
    @Optional() @Inject(AUTH_SIGN_IN_LINKS) private readonly idps?: AuthSignInLinks,
    // Sign 1.14 — payment availability (absent ⇒ payments off).
    @Optional() private readonly payments?: SignPaymentsGate,
    // TEMPLATE-PRODUCT-1 §8.1 / §8.5 — the template plan (P-6) and the person's live template
    // grants (absent ⇒ template_plan null, no Studio, no "Use as it is").
    @Optional() @Inject(COMMERCE_TEMPLATE_PLANS) private readonly templatePlans?: CommerceTemplatePlans,
    // M-A13 R-4 — Word upload capability (absent ⇒ false).
    @Optional() @Inject(WORD_CONVERSION_PORT) private readonly wordConversion?: WordConversionPort,
    // SIGN-FREE-PARITY-1 S5 — the per-plan WhatsApp entitlement (absent ⇒ launch availability only).
    @Optional() private readonly whatsappPlan?: SignWhatsappPlanGate,
    // SMS-CONSENT-1 — plan + certification for the SMS features (absent ⇒ launch availability only).
    @Optional() private readonly smsPolicy?: SignSmsPolicy,
  ) {}

  // TEMPLATE-PRODUCT-1 §8.1 / §8.5 — read only while sign.templates is available (every template
  // route is refused before the plan otherwise, so there is nothing to offer).
  private async templateView(auth: AuthContextType, kind: string, available: boolean): Promise<{ template_plan: TemplatePlan | null; template_studio: boolean; template_use_as_is: boolean }> {
    if (!available) return { template_plan: null, template_studio: false, template_use_as_is: false };
    const plan = this.templatePlans === undefined ? null : templatePlanOf(await this.templatePlans.of(auth.tenant_id));
    const can = templateAuthority(kind, await templateGrantsOf(this.org, auth.sub, auth.tenant_id));
    const usable = plan === 'INCLUDED';
    return { template_plan: plan, template_studio: usable && can.studio, template_use_as_is: usable && can.use_as_is };
  }

  // Sign Mobile B-11 (directive §4) — "Signed in with Google/Microsoft". The source
  // is the provider recorded on the user's identity link (AUTH-SIGNIN-1 R2,
  // ExternalIdentityIdp): exactly one recorded provider names it. A user with no
  // recorded provider (a link made before R2) in a tenant that ENFORCES its pin
  // (R1) can only have signed in through that pin. Anything else is null — never
  // a guess.
  async identityProviderOf(user_id: string, tenant_id: string): Promise<SignInProvider | null> {
    if (this.idps === undefined) return null;
    try {
      const recorded = [...new Set((await this.idps.recordedIdps({ user_id })).idps.map((x) => normalizeIdp(x)))];
      if (recorded.length === 1) {
        const only = recorded[0];
        return only === 'google' || only === 'microsoft' || only === 'apple' ? only : null;
      }
      if (recorded.length > 1) return null;
      const policy = await this.org.idpPolicy({ tenant_id });
      const pin = policy.enforced ? normalizeIdp(policy.pin) : null;
      return pin === 'google' || pin === 'microsoft' || pin === 'apple' ? pin : null;
    } catch {
      return null;
    }
  }

  async tenantOf(tenant_id: string, requestId: string): Promise<SignTenant> {
    const tenant = await signTenantById(this.org, tenant_id, requestId);
    if (tenant === null) {
      throw new AramoError('INSUFFICIENT_PERMISSIONS', 'Tenant not found for this session', 403, { requestId, details: { reason: 'tenant_unknown' } });
    }
    return tenant;
  }

  async tenantKind(tenant_id: string, requestId: string): Promise<string> {
    return (await this.tenantOf(tenant_id, requestId)).kind;
  }

  // FORMS-1 R-3 — the name a public form page shows for the publishing account: the organization's
  // name, or for a Personal account the publisher's own name (personalWorkspaceLabel without the
  // "— Personal" suffix, which means nothing to a respondent).
  async publicAccountName(tenant_id: string, owner_user_id: string, requestId: string): Promise<string> {
    const tenant = await this.tenantOf(tenant_id, requestId);
    if (tenant.kind !== 'PERSONAL') return tenant.organization_name;
    const name = ((await this.users.displayName(owner_user_id, requestId).catch(() => null)) ?? '').trim();
    return name.length > 0 ? name : 'Aramo Sign';
  }

  // FORMS-1 R-4 — the publisher's email for the "form paused" notice, while their account is
  // active in this tenant (null otherwise: the notice is skipped).
  async activeUserEmail(tenant_id: string, user_id: string, requestId: string): Promise<{ email: string; name: string } | null> {
    const user = await this.org.user({ tenant_id, user_id }, requestId).catch(() => null);
    if (user === null || !user.is_active || user.deactivated_at !== null || user.email === null || user.email === undefined) return null;
    return { email: user.email, name: user.display_name ?? user.email };
  }

  /**
   * Client Rule Consolidation C1 — whether the tenant may author and change envelopes (BUSINESS,
   * or PERSONAL while Personal sending is open): the `author` check of the envelope actions.
   */
  authoringOpen(tenant: Pick<TenantDto, 'kind' | 'status'>): boolean {
    return tenant.kind === 'BUSINESS' || this.personalAuthoringOpen(tenant);
  }

  /** Personal Free v1.1 — a bound PERSONAL tenant while Personal sending is switched on. */
  personalAuthoringOpen(tenant: Pick<TenantDto, 'kind' | 'status'>): boolean {
    return this.personal !== undefined && this.personal.authoringOpen(tenant);
  }

  // Backend refusal for authoring / lifecycle writes from a PERSONAL tenant
  // (lifted only per personalAuthoringOpen).
  async assertCanAuthor(auth: AuthContextType, requestId: string): Promise<void> {
    await this.assertCanAuthorTenant(auth, requestId);
  }

  /** assertCanAuthor, returning the tenant (the send / remind paths need its kind). */
  async assertCanAuthorTenant(auth: AuthContextType, requestId: string): Promise<SignTenant> {
    const tenant = await this.tenantOf(auth.tenant_id, requestId);
    if (tenant.kind === 'BUSINESS') return tenant;
    // Client Rule Consolidation C1 — the same `author` check the envelope `actions` use.
    const refused = authorRefusal(this.authoringOpen(tenant));
    if (refused !== null && refused !== 'noop') throw refusalError(refused, requestId);
    // Personal Free v1.1 §4 — the FREE subscription is in place before any upload / send.
    await this.personal?.ensureFreeSubscription(tenant);
    return tenant;
  }

  // Business-only actions (e.g. a paid checkout): refused for every non-BUSINESS
  // tenant whatever the Personal mode — the Personal Free plan is never purchased.
  async assertBusiness(auth: AuthContextType, requestId: string): Promise<void> {
    if ((await this.tenantKind(auth.tenant_id, requestId)) !== 'BUSINESS') throw personalSendingNotEnabled(requestId);
  }

  async context(auth: AuthContextType, requestId: string): Promise<SenderContextView> {
    const tenant = await this.tenantOf(auth.tenant_id, requestId);
    const user = await this.org.user({ tenant_id: auth.tenant_id, user_id: auth.sub }, requestId);
    const slug = tenant.slug;
    const scopes = new Set(auth.scopes);
    const business = tenant.kind === 'BUSINESS';
    const personalOpen = !business && this.personalAuthoringOpen(tenant);
    // Personal Free v1.1 §4 — the FREE subscription opens lazily on first read.
    if (personalOpen) await this.personal?.ensureFreeSubscription(tenant);
    const permissions = {
      read: scopes.has(ESIGN_READ_SCOPE),
      read_all: business && scopes.has(ESIGN_SCOPE.ENVELOPE_READ_ALL),
      create: scopes.has(ESIGN_CREATE_SCOPE),
      send: scopes.has(ESIGN_SEND_SCOPE),
      manage_all: business && scopes.has(ESIGN_SCOPE.ENVELOPE_MANAGE_ALL),
      contacts: scopes.has(ESIGN_SCOPE.CONTACT_READ),
      members: business && scopes.has(ESIGN_SCOPE.MEMBER_MANAGE),
      // ROLES-1 PR-2 (§3.4) — sign:billing:manage only (the tenant_owner bundle).
      billing: business && scopes.has(ESIGN_SCOPE.BILLING_MANAGE),
      templates: scopes.has(DOCUMENT_TEMPLATE_READ_SCOPE),
      reports: business && scopes.has(ESIGN_SCOPE.REPORT_READ),
    };
    const tenantBase = tenantHostBase(slug);
    // M-A8 §2.1 — the membership's roles are read for both kinds: org_admin (BUSINESS)
    // and personal_account_owner (PERSONAL tenant_owner).
    const roleKeys = await activeRoleKeysOf(this.org, auth.tenant_id, auth.sub, requestId);
    const org_admin = business && roleKeys.some((k) => k === 'tenant_owner' || k === 'tenant_admin');
    const personal_account_owner = !business && tenant.kind === 'PERSONAL' && roleKeys.includes('tenant_owner');
    const templatesAvailable = (this.features ?? new SignFeatureGate()).isAvailable(SIGN_TEMPLATES_FEATURE);
    const templates = await this.templateView(auth, tenant.kind, templatesAvailable && permissions.templates);
    const gate = this.features ?? new SignFeatureGate();
    // SMS-CONSENT-1 R-2 / R-4 — launched AND in the plan AND certified; read only when a key is launched.
    const smsLaunched = gate.isAvailable(SIGN_SMS_DELIVERY_FEATURE) || gate.isAvailable(SIGN_SMS_OTP_FEATURE);
    const sms =
      this.smsPolicy !== undefined && smsLaunched
        ? await this.smsPolicy.featureState(tenant.id).catch(() => ({ sms_delivery: false, sms_otp: false, sms_certification: { required: false, certified: false } }))
        : { sms_delivery: gate.isAvailable(SIGN_SMS_DELIVERY_FEATURE), sms_otp: gate.isAvailable(SIGN_SMS_OTP_FEATURE), sms_certification: { required: false, certified: false } };
    return {
      user: { id: auth.sub, email: user?.email ?? null, display_name: user?.display_name ?? null, identity_provider: await this.identityProviderOf(auth.sub, auth.tenant_id) },
      tenant: {
        id: tenant.id,
        name: tenant.kind === 'PERSONAL' ? personalWorkspaceLabel(await this.users.displayName(auth.sub, requestId)) : tenant.organization_name,
        kind: tenant.kind,
      },
      workspace: business ? 'sign' : 'personal',
      permissions,
      features: {
        templates: templatesAvailable,
        in_person_signing: (this.features ?? new SignFeatureGate()).isAvailable(SIGN_IN_PERSON_SIGNING_FEATURE),
        custom_roles: business && (this.features ?? new SignFeatureGate()).isAvailable(SIGN_CUSTOM_ROLES_FEATURE),
        witness_signing: business && (this.features ?? new SignFeatureGate()).isAvailable(SIGN_WITNESS_SIGNING_FEATURE),
        delegate_signing: business && (this.features ?? new SignFeatureGate()).isAvailable(SIGN_DELEGATE_SIGNING_FEATURE),
        access_code: (this.features ?? new SignFeatureGate()).isAvailable(SIGN_ACCESS_CODE_FEATURE),
        // SMS-CONSENT-1 — launched AND in the plan (BUSINESS on, PERSONAL off) AND the organization certified.
        sms_delivery: sms.sms_delivery,
        // SIGN-FREE-PARITY-1 S5 — launched AND in the account's plan (FP-R3: off on Free, on for Business).
        whatsapp_delivery:
          (this.features ?? new SignFeatureGate()).isAvailable(SIGN_WHATSAPP_DELIVERY_FEATURE) && (this.whatsappPlan === undefined ? true : await this.whatsappPlan.entitled(tenant.id)),
        sms_otp: sms.sms_otp,
        // SIGN-FREE-PARITY-1 S3 (FP-R4) — every plan: launch availability only.
        email_otp: (this.features ?? new SignFeatureGate()).isAvailable(SIGN_EMAIL_OTP_FEATURE),
        // B2 — identity checks are refused for a Personal account (plan_not_eligible).
        id_verification: business && (this.features ?? new SignFeatureGate()).isAvailable(SIGN_ID_VERIFICATION_FEATURE),
        kba: business && (this.features ?? new SignFeatureGate()).isAvailable(SIGN_KBA_FEATURE),
        payments: this.payments === undefined ? false : await this.payments.available(tenant.id).catch(() => false),
        qes: (this.features ?? new SignFeatureGate()).isAvailable(SIGN_QES_FEATURE),
        india_estamp: (this.features ?? new SignFeatureGate()).isAvailable(SIGN_INDIA_ESTAMP_FEATURE),
        // Feature-Parity §1.13 — plans B+: never true for a PERSONAL tenant.
        reports: business && (this.features ?? new SignFeatureGate()).isAvailable(SIGN_REPORTS_FEATURE),
        forms: gate.isAvailable(SIGN_FORMS_FEATURE) && templatesAvailable && templates.template_plan === 'INCLUDED' && permissions.templates && permissions.create && permissions.send,
      },
      can_send: (business || personalOpen) && permissions.create && permissions.send,
      personal_sending_enabled: personalOpen,
      organization_url: business && tenantBase !== null ? `${tenantBase}/org/profile` : null,
      org_admin,
      signing_link_valid_days: SIGNING_LINK_VALID_DAYS,
      organization_roles_url: business && tenantBase !== null ? `${tenantBase}/org/roles` : null,
      // SUBDOMAIN-1 (LOCKED) S-6 — the owner chooses the organization's Aramo address in
      // Settings while it has none (the links above stay null until then).
      organization_owner: business && roleKeys.includes('tenant_owner'),
      organization_address_needed: business && (slug === null || slug.length === 0),
      app_home_url: tenantBase !== null ? `${tenantBase}/` : null,
      personal_account_owner,
      ...templates,
      word_conversion_enabled: this.wordConversion?.enabled === true,
      // SIGN-FREE-PARITY-1 A1 — a provider in preview is listed only for a listed user.
      cloud_storage: offeredCloudProviders((k) => (this.features ?? new SignFeatureGate()).isAvailable(k), process.env, auth.sub),
      sms_certification: sms.sms_certification,
    };
  }
}

function personalSendingNotEnabled(requestId: string): AramoError {
  return refusalError(personalSendingRefusal(), requestId);
}

// The tenant host base URL. `SIGN_TENANT_HOST_URL_TEMPLATE` (e.g.
// `https://{slug}.aramo.ai`, or `http://localhost:4205` for the local App Home
// topology); default `https://{slug}.aramo.ai`. Null without a slug.
export function tenantHostBase(slug: string | null, env: NodeJS.ProcessEnv = process.env): string | null {
  const template = env['SIGN_TENANT_HOST_URL_TEMPLATE'] ?? 'https://{slug}.aramo.ai';
  if (!template.includes('{slug}')) return template.replace(/\/+$/, '');
  if (slug === null || slug.length === 0) return null;
  return template.replace('{slug}', slug).replace(/\/+$/, '');
}

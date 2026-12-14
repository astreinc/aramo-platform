import { useEffect, useState } from 'react';
import { NavLink, Navigate, useLocation, useParams } from 'react-router-dom';
import { logout, ssoEntryHref } from '@aramo/fe-foundation';
// Org Microsoft Phase 3 R-6 / R-9 — the ONE organization Microsoft 365 panel (shared with Org Home).
import { MicrosoftConnectionPanel } from '@aramo/org-admin-web/microsoft';
import { AUDIT_COPY, NOTIFICATIONS_EMAIL_COPY, NOTIFICATIONS_PUSH_IN_APP_COPY, SHAREPOINT_COPY, cloudProvidersOf, recipientVerificationCopy } from '@aramo/sign-client';

import { notificationPrefsApi, smsCertificationApi, type SmsCertificationStatus } from '../api';
import { orgLinkWithReturn } from '../org-link';
import { Btn, Icon, LinkBtn, Loading } from '../ui';
import { useWorkspace } from '../workspace';

import { BillingPanel } from './Billing';
// Feature-Parity §1.10 — Settings → Branding (dark until `sign.branding` is offered).
import { BrandingSection } from './Branding';
import { DomainCard } from './DomainCard';
import { OrgAddressCard } from './OrgAddressCard';
import { PersonalPlanPanel } from './PersonalPlan';
import { PrivacyRequestsSection } from './PrivacyRequests';
// UAT SIG-05 — the default signature and initials (the app's Account section, on the web).
import { SavedSignatureSection } from './SavedSignature';
// UAT PRF-01 — the Sign profile (the app's My profile).
import { MyProfileSection } from './MyProfile';
// UAT SIG-12 — the date format stamped on envelopes the user sends (the app's Preferences).
import { SignPreferencesSection } from './SignPreferences';
import { RetentionSection } from './Retention';
// Apple Go-Live A1 L-7 — Sign-in methods (add / remove a provider while signed in).
import { SignInMethodsSection } from './SignInMethods';
import { PaymentsSection } from './Payments';
import { DevicesSection } from './DevicesSection';
// SIGN-FREE-PARITY-1 S6 — Connected storage (shown only while a provider is offered).
import { CloudStorageSection } from './CloudStorage';
import { ConnectedAppsSection } from './ConnectedApps';
// Org Microsoft SharePoint Phase 3 R-7 — the organization's SharePoint filing library (Sign admin).
import { SharePointFilingSection, useSharePointFilingOffered } from './SharePoint';
import { IntegrationsAdmin } from './IntegrationsAdmin';
// SMS-CONSENT-1 §2 — the organization's SMS certification and the user's own text messages.
import { SmsCertificationSection } from './SmsCertification';
import { TextMessagesSection } from './TextMessages';

// ORG-UX-1 §6/§7.2 — Organization links carry this Sign Settings page as the return.
function useOrgLink(): (orgUrl: string) => string {
  const { pathname } = useLocation();
  return (orgUrl) => orgLinkWithReturn(orgUrl, `${window.location.origin}${pathname}`);
}

// Sign Settings (change log §B): Personal (Shared · read-only vs Sign-only),
// Branding, Signing security, Integrations, Envelope audit, and the two links out
// to Organization administration (the single shared authority for the tenant
// profile and users), and (Aramo Sign launch) Plan & billing. Nothing here pretends to persist: Sign-only notification
// storage does not exist yet, so those controls ship as labelled seams. Branding (Feature-Parity §1.10) is
// backend-held and reports whether it is offered (Branding.tsx).

const SECTIONS = [
  { key: 'personal', label: 'Personal' },
  // UAT PRF-01 — the Sign profile (the app's My profile, M-A12 W1-E).
  { key: 'profile', label: 'My profile' },
  { key: 'billing', label: 'Plan & billing' },
  // Amendment M-A18 — the phones signed in to this account, each with Sign out.
  { key: 'devices', label: 'Devices' },
  // SIGN-FREE-PARITY-1 S6 — the user's connected cloud storage accounts (every plan; per user).
  { key: 'storage', label: 'Connected storage' },
  // Domain-Enforcement P3 §4 — the organization's email-domain verification
  // (organization owner / admin: tenant:admin:domain). Key matches Billing's
  // DOMAIN_SETTINGS_HREF (/sign/settings/domain).
  { key: 'domain', label: 'Domain' },
  // ORG-UX-1 §6 — a pointer to Organization → Users & product access (no role editing here).
  { key: 'members', label: 'Users & roles' },
  { key: 'branding', label: 'Branding' },
  { key: 'security', label: 'Signing security' },
  // Retention and Purge directive (DocuSign parity) — keep forever, or purge after N days.
  { key: 'retention', label: 'Document retention' },
  // Org Microsoft SharePoint Phase 3 R-7 — file completed agreements in one SharePoint library
  // (Business; shown only while the server says SharePoint is available).
  { key: 'sharepoint', label: SHAREPOINT_COPY.settings_title },
  // Aramo Sign 1.14 — payment collection through the organization's own Stripe account.
  { key: 'payments', label: 'Payments' },
  // SMS-CONSENT-1 §2 (R-2) — Business owner / admin certify once (shown only while texts are available).
  { key: 'sms', label: 'Text messages (SMS)' },
  { key: 'integrations', label: 'Integrations' },
  // Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-11 — the apps the user allowed (Business).
  { key: 'connected', label: 'Connected apps' },
  { key: 'audit', label: AUDIT_COPY.tab },
] as const;

export function SettingsPage({ scopes = [] }: { scopes?: readonly string[] } = {}) {
  const { section = 'personal' } = useParams();
  const { base, ctx } = useWorkspace();
  const personalWs = ctx.workspace === 'personal';
  // Sign Unified Product S-1 — Members only for holders of sign:member:manage.
  const cloudOffered = cloudProvidersOf(ctx).length > 0;
  // SMS-CONSENT-1 §2 — read only for a Business organization's owner / admin; the section
  // shows only while the server says texts are available (dark until then, R-8).
  const smsAdmin = !personalWs && ctx.org_admin === true;
  const [smsCert, setSmsCert] = useState<SmsCertificationStatus | null | 'loading'>(smsAdmin ? 'loading' : null);
  useEffect(() => {
    if (!smsAdmin) return undefined;
    let live = true;
    smsCertificationApi.get().then(
      (s) => {
        if (live) setSmsCert(s);
      },
      () => {
        if (live) setSmsCert(null);
      },
    );
    return () => {
      live = false;
    };
  }, [smsAdmin]);
  const smsStatus = smsCert !== null && smsCert !== 'loading' && smsCert.available === true ? smsCert : null;
  const smsOffered = smsStatus !== null;
  const sharePointOffered = useSharePointFilingOffered(!personalWs);
  const allowed = (
    personalWs
      ? ['personal', 'profile', 'billing', 'devices', 'storage', 'retention', 'connected']
      : SECTIONS.map((s) => s.key)
          .filter((k) => k !== 'members' || ctx.permissions.members === true)
          .filter((k) => k !== 'domain' || scopes.includes('tenant:admin:domain'))
          // Sign 1.14 — shown only while payments are available to this organization.
          .filter((k) => k !== 'payments' || ctx.features?.payments === true)
          .filter((k) => k !== 'sms' || smsOffered)
          .filter((k) => k !== 'sharepoint' || sharePointOffered === true)
  )
    // SIGN-FREE-PARITY-1 S6 — shown only while a cloud storage provider is offered.
    .filter((k) => k !== 'storage' || cloudOffered);
  if (section === 'sms' && smsCert === 'loading') return <Loading />;
  if (section === 'sharepoint' && sharePointOffered === 'loading') return <Loading />;
  if (!allowed.includes(section)) return <Navigate to={`${base}/settings/personal`} replace />;
  const org = ctx.organization_url;
  const orgLink = useOrgLink();
  return (
    <div className="sg-page sg-page--wide">
      <h1 className="sg-h1" style={{ marginBottom: 18 }}>
        Settings
      </h1>
      <div className="sg-settings">
        <nav className="sg-setnav" aria-label="Settings sections">
          {SECTIONS.filter((s) => allowed.includes(s.key)).map((s) => (
            <NavLink key={s.key} to={`${base}/settings/${s.key}`} className={({ isActive }) => (isActive ? 'sg-setnav--on' : '')}>
              {s.label}
            </NavLink>
          ))}
          {!personalWs && org !== null ? (
            <a href={orgLink(org)} data-testid="settings-org-profile">
              Organization profile <Icon name="ext" size={12} />
            </a>
          ) : null}
        </nav>
        <div className="sg-grid">
          {section === 'personal' ? <PersonalSection /> : null}
          {section === 'profile' ? <MyProfileSection /> : null}
          {/* Catalog v2 §4.3 — Personal accounts see their own plan and the Standard upgrade. */}
          {section === 'billing' ? personalWs ? <PersonalPlanPanel /> : <BillingPanel /> : null}
          {section === 'devices' ? <DevicesSection /> : null}
          {section === 'storage' ? <CloudStorageSection /> : null}
          {section === 'domain' ? <DomainCard /> : null}
          {section === 'members' ? <UsersRolesSection /> : null}
          {section === 'branding' ? <BrandingSection /> : null}
          {section === 'security' ? <SecuritySection /> : null}
          {section === 'retention' ? <RetentionSection /> : null}
          {section === 'sharepoint' ? <SharePointFilingSection /> : null}
          {section === 'payments' ? <PaymentsSection /> : null}
          {section === 'sms' && smsStatus !== null ? <SmsCertificationSection status={smsStatus} onChange={setSmsCert} /> : null}
          {section === 'integrations' ? <IntegrationsSection admin={scopes.includes('sign:integration:manage')} /> : null}
          {section === 'connected' ? <ConnectedAppsSection /> : null}
          {section === 'audit' ? <AuditSection /> : null}
        </div>
      </div>
    </div>
  );
}

function PersonalSection() {
  const { ctx } = useWorkspace();
  const [pushAvailable, setPushAvailable] = useState(false);
  useEffect(() => {
    let live = true;
    notificationPrefsApi
      .push()
      .then((on) => {
        if (live) setPushAvailable(on);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  return (
    <>
      <section className="sg-card" data-testid="settings-account">
        <div className="sg-card__head">
          Your Aramo account <span className="sg-tag sg-tag--grey">Shared · read-only here</span>
          {ctx.app_home_url !== null ? (
            <a className="sg-card__end sg-btn sg-btn--sm" href={ssoEntryHref(`${ctx.app_home_url}preferences`, 'org')}>
              Manage in Aramo account <span className="sg-tag sg-tag--dark">App Home</span>
            </a>
          ) : null}
        </div>
        <div className="sg-card__body">
          <div className="sg-kv">
            <div>
              <div className="sg-kv__k">Name</div>
              <div className="sg-kv__v">{ctx.user.display_name ?? '—'}</div>
            </div>
            <div>
              <div className="sg-kv__k">Email</div>
              <div className="sg-kv__v">{ctx.user.email ?? '—'}</div>
            </div>
            <div>
              <div className="sg-kv__k">Organization</div>
              <div className="sg-kv__v">{ctx.tenant.name}</div>
            </div>
            <div>
              <div className="sg-kv__k">Account type</div>
              <div className="sg-kv__v">{ctx.tenant.kind === 'PERSONAL' ? 'Personal' : 'Business'}</div>
            </div>
          </div>
          <p className="sg-help" style={{ marginTop: 12 }}>
            Your name, email, password and sign-in method belong to your shared Aramo account and are the same in every Aramo app.
          </p>
        </div>
      </section>
      <SignInMethodsSection />
      <SavedSignatureSection />
      <SignPreferencesSection />
      {/* SMS-CONSENT-1 §2 (R-3) — the user's own number and consent (only while texts are available). */}
      <TextMessagesSection />
      {/* P0-HONESTY-1 H-2 — say what is true: which emails go out; push settings live in the app
          (shown only while push really works, H-5). No disabled controls. */}
      <section className="sg-card" data-testid="notifications-card">
        <div className="sg-card__head">Notifications</div>
        <div className="sg-card__body">
          <p className="sg-help" style={{ marginTop: 0 }}>{NOTIFICATIONS_EMAIL_COPY}</p>
          {pushAvailable ? <p className="sg-help" data-testid="notifications-push-in-app">{NOTIFICATIONS_PUSH_IN_APP_COPY}</p> : null}
        </div>
      </section>
      <section className="sg-card">
        <div className="sg-card__body">
          <div style={{ fontWeight: 600, marginBottom: 6 }}>Session</div>
          <span className="sg-muted">Signed in through Aramo Identity. </span>
          <LinkBtn onClick={() => void logout()}>Sign out</LinkBtn>
        </div>
      </section>
      {/* M-A7 §3.3 + M-A8 §2 — privacy requests for every account type; "Delete my account" only
          for the Personal account owner (backend-decided; an older backend without the flag
          falls back to the workspace kind). Business users are organization-managed. */}
      <PrivacyRequestsSection personal={ctx.personal_account_owner ?? ctx.workspace === 'personal'} />
      {/* ONE-EXIT-1 OE-1 — Delete is the one way to leave (as in the app); no self-service Close. */}
    </>
  );
}

function SecuritySection() {
  const { ctx } = useWorkspace();
  const verification = recipientVerificationCopy(ctx.signing_link_valid_days ?? 7);
  return (
    <>
      {/* P0-HONESTY-1 H-1 — what ships today: a secure link for everyone, plus per-recipient
          access code, email code, text code (where available) or ID check. No "proposal" text. */}
      <section className="sg-card" data-testid="recipient-verification">
        <div className="sg-card__head">Recipient verification</div>
        <div className="sg-card__body">
          <p className="sg-help" style={{ marginTop: 0 }}>{verification.link}</p>
          <p className="sg-help">{verification.options}</p>
        </div>
      </section>
      <section className="sg-card">
        <div className="sg-card__body">
          <div style={{ fontWeight: 600, marginBottom: 6 }}>Sender access</div>
          <span className="sg-muted">
            Sender and admin sign-in is handled by Aramo Identity, including any single sign-on with your organization’s identity provider. MFA, session length and
            password policy are configured there, not in Aramo Sign.
          </span>
        </div>
      </section>
      <RetentionPointer />
    </>
  );
}

function RetentionPointer() {
  const { base } = useWorkspace();
  return (
    <section className="sg-card">
      <div className="sg-card__body">
        <div style={{ fontWeight: 600, marginBottom: 6 }}>Retention</div>
        <span className="sg-muted">How long completed documents are kept is set in </span>
        <NavLink to={`${base}/settings/retention`}>Document retention</NavLink>.
      </div>
    </section>
  );
}

function IntegrationsSection({ admin = false }: { admin?: boolean } = {}) {
  const { ctx } = useWorkspace();
  // Org Microsoft Phase 3 R-9 — Business only (Personal never reaches Integrations; the guard here
  // keeps it so). Who may change it and whether it is available are the server's answer
  // (can_manage / available on GET /v1/org/microsoft), read by the shared panel itself.
  const business = ctx.workspace !== 'personal';
  const cards: { name: string; tag: [string, string]; text: string; action?: { label: string; href?: string } }[] = [
    {
      name: 'Aramo ATS',
      tag: ['Existing · domain', 'ok'],
      text: 'ATS recruiting flows (Right to Represent, offer letters) use Aramo Sign. Their envelopes appear in your envelope list, marked “From Aramo ATS”, and are managed in the ATS.',
      ...(ctx.app_home_url !== null ? { action: { label: 'Open Aramo ATS', href: ssoEntryHref(`${ctx.app_home_url}ats/`, 'recruiter') } } : {}),
    },
    { name: 'Google Workspace', tag: ['Conceptual', 'grey'], text: 'Start envelopes from Drive; completed documents back to Drive.' },
    { name: 'Salesforce', tag: ['Conceptual', 'grey'], text: 'Send from an opportunity; status on the record.' },
    { name: 'Identity providers', tag: ['Existing · auth-service', 'ok'], text: 'Aramo’s shared auth-service signs senders in to this console.' },
  ];
  // Public API Phase 1 (R-11) — the REST API and Webhooks cards are now the live admin panel
  // (API applications with their webhooks) for Sign admins.
  return (
    <>
    {admin ? <IntegrationsAdmin /> : null}
    {/* Org Microsoft Phase 3 R-6 — the Microsoft 365 card is now the live shared panel. */}
    {business ? (
      <section data-testid="integration-microsoft" style={{ maxWidth: 820 }}>
        <MicrosoftConnectionPanel />
      </section>
    ) : null}
    <div className="sg-grid" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))' }}>
      {cards.map((c) => (
        <section key={c.name} className="sg-card" data-testid="integration-card">
          <div className="sg-card__body" style={{ display: 'flex', flexDirection: 'column', gap: 10, height: '100%' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <strong>{c.name}</strong>
              <span className={`sg-tag sg-tag--${c.tag[1]}`} style={{ marginLeft: 'auto', textTransform: 'none', letterSpacing: 0 }}>
                {c.tag[0]}
              </span>
            </div>
            <div className="sg-muted" style={{ flex: 1 }}>
              {c.text}
            </div>
            {c.action?.href !== undefined ? (
              <a className="sg-btn sg-btn--sm" style={{ alignSelf: 'flex-start' }} href={c.action.href}>
                {c.action.label}
              </a>
            ) : (
              <Btn size="sm" disabled style={{ alignSelf: 'flex-start' }}>
                Not available
              </Btn>
            )}
          </div>
        </section>
      ))}
    </div>
    </>
  );
}

// P0-HONESTY-1 H-3 (UAT ADM-07) — no false "nothing to audit": envelope activity lives in Activity;
// organization changes (members, roles, domains, settings) are in the organization audit in App
// Home, linked for owners and admins only.
function AuditSection() {
  const { base, ctx } = useWorkspace();
  const orgAudit = ctx.org_admin === true && ctx.app_home_url !== null ? `${ctx.app_home_url.replace(/\/+$/, '')}/org/audit` : null;
  return (
    <section className="sg-card" data-testid="audit-card">
      <div className="sg-card__head">{AUDIT_COPY.tab}</div>
      <div className="sg-card__body">
        <p className="sg-help" style={{ marginTop: 0 }}>
          {AUDIT_COPY.activity} <NavLink to={`${base}/activity`}>{AUDIT_COPY.activityLink}</NavLink>
        </p>
        {orgAudit !== null ? (
          <p className="sg-help" data-testid="audit-org">
            {AUDIT_COPY.org} <a href={orgAudit}>{AUDIT_COPY.orgLink}</a>
          </p>
        ) : null}
      </div>
    </section>
  );
}

// Sign Unified Product S-1 — Sign member administration. Lists the organization's
// members with their Sign role; a holder of sign:member:manage assigns or removes
// it. Ownership of the organization (and its plan) belongs to the organization
// owner (ROLES-1 PR-2) — the backend enforces every rule and its message is shown
// as is. ROLES-1 PR-3 (§3.5): the Sign Owner role is retired; each member's
// organization role (Tenant Owner / Tenant Admin — the Sign Owner / Admin
// equivalents) is shown read-only next to the Sign role, and a member holding one
// already has that Sign access whatever their Sign role.
// ORG-UX-1 (Directive v1.0 LOCKED §6, H1/P7, Lead Correction C) — Sign no longer assigns
// roles. Organization → Users & product access is the single role-assignment surface (by
// an organization administrator: tenant_owner / tenant_admin). This card only points
// there; Sign-specific settings stay with sign_admin.
function UsersRolesSection() {
  const { ctx } = useWorkspace();
  const target = ctx.organization_roles_url ?? null;
  const orgLink = useOrgLink();
  return (
    <div className="sg-col">
      <section className="sg-card" data-testid="settings-users-roles">
        <div className="sg-card__head">
          <div>
            <h3>Users &amp; roles</h3>
            <p className="sg-help">Roles for every Aramo app are managed in your organization.</p>
          </div>
        </div>
        <div className="sg-card__body">
          {/* SUBDOMAIN-1 (LOCKED) S-6 — no Aramo address yet: the owner chooses it here. */}
          {ctx.org_admin === true && ctx.organization_address_needed === true ? (
            ctx.organization_owner === true ? (
              <OrgAddressCard />
            ) : (
              <p className="sg-help" data-testid="settings-ask-owner-address">
                Your organization doesn’t have an Aramo address yet. Ask your organization owner to choose it here, in Settings → Users &amp; roles.
              </p>
            )
          ) : ctx.org_admin === true && target !== null ? (
            <a className="sg-btn sg-btn--primary sg-btn--sm" href={orgLink(target)} data-testid="settings-manage-in-org">
              Manage in Organization → Users &amp; product access
            </a>
          ) : (
            <p className="sg-help" data-testid="settings-ask-org-admin">
              Ask your organization admin to change roles.
            </p>
          )}
        </div>
      </section>
    </div>
  );
}

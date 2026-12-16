import { lazy, Suspense, type ReactNode } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { AUTH_PRODUCTS, RouteGuard, SignedOut, ToastProvider, logout, useSession } from '@aramo/fe-foundation';
import { homeCardParams } from '@aramo/sign-client';

import { Dashboard } from './pages/Dashboard';
import { EnvelopeActivity, EnvelopeDetail } from './pages/EnvelopeDetail';
import { AgreementsList } from './pages/AgreementsList';
import { EnvelopeSent, EnvelopeWizard, NewEnvelope } from './pages/EnvelopeWizard';
import { BillingPanel } from './pages/Billing';
import { InboxPage } from './pages/Inbox';
import { FolderPage, FoldersPage } from './folders';
import { PendingInboxClaim } from './PendingInboxClaim';
import { SettingsPage } from './pages/Settings';
import { ActivityPage, ContactsPage, DocumentsPage } from './pages/WorkspacePages';
import { ReportsRoute } from './pages/Reports';
import { TemplatesPage } from './pages/Templates';
import { FormsPage } from './pages/Forms';
import { CustomRolesPage } from './pages/CustomRoles';
import { LoginPage } from './routes/LoginPage';
import { SignupPage, SignupVerifyPage } from './routes/SignupPage';
import { PersonalSignupPage } from './routes/PersonalSignupPage';
import { ReportPage } from './routes/ReportPage';
import { DeleteAccountPage } from './routes/DeleteAccountPage';
import { DomainDelegatePage } from './routes/DomainDelegatePage';
import { DevelopersPage } from './routes/DevelopersPage';
import { OAuthConsentPage } from './pages/OAuthConsent';
import { DomainCard } from './pages/DomainCard';
import { AccountClosedPage, ClosedAccountGuard } from './pages/AccountClose';
import { ConsoleShell } from './shell';
import { Btn, Loading } from './ui';
import { LegalAcceptanceGate } from './legal/LegalAcceptance';
import { LegalChangeNotice } from './legal/LegalChangeNotice';
import { WorkspaceProvider, useSenderContext, useWorkspace, type Workspace } from './workspace';
import type { SenderContext } from './api';

// Aramo Sign Personal (Free) — the published legal texts load as their own chunk
// (the texts are bundled into it, never into the workspace entry).
const LegalDocumentPage = lazy(() => import('./legal/LegalPage').then((m) => ({ default: m.LegalDocumentPage })));
const LegalNotFound = lazy(() => import('./legal/LegalPage').then((m) => ({ default: m.LegalNotFound })));
const ThirdPartyNoticesPage = lazy(() => import('./legal/LegalPage').then((m) => ({ default: m.ThirdPartyNoticesPage })));
// M-A7 §5.1 (R-8) — the public legal index, the terms index and the help page.
const LegalIndexPage = lazy(() => import('./legal/LegalPage').then((m) => ({ default: m.LegalIndexPage })));
const TermsIndexPage = lazy(() => import('./legal/LegalPage').then((m) => ({ default: m.TermsIndexPage })));
const HelpPage = lazy(() => import('./legal/HelpPage').then((m) => ({ default: m.HelpPage })));
const lazyPage = (node: ReactNode) => <Suspense fallback={<Loading />}>{node}</Suspense>;

// The Aramo Sign WORKSPACE — the signed-in zone of the one Sign application on
// sign.aramo.ai (Sign Unified Product S-2; directive §4.1, amending the Lead Host
// & Workspace Ruling v1.0), one workspace for BUSINESS and PERSONAL accounts:
//   /            resolves the workspace from the BACKEND context, then redirects
//   /sign/*      BUSINESS organization workspace
//   /personal/*  PERSONAL workspace (sending not enabled)
//   /login       login landing (?error=<CODE>), /signed-out public landing
//   /signup      public self-service BUSINESS signup (+ /signup/verify; dark)
//   /signup/personal  public Personal (Free) signup; /report  "Report this email"
//   /delete-account  public deletion / privacy requests (M-A7 §3.3)
//   /legal/:slug[/:version]  published legal texts; /legal/third-party-notices
//   /legal  the published documents; /legal/terms  the terms that apply; /help (M-A7 §5.1)
// The route prefix never authorizes: the backend decides tenant, kind, entitlement
// and every action; a mismatched prefix is redirected to the backend's workspace.
// Guest signing (/s/:token, /d/:token) is a separate zone that never loads this
// code (src/zones.ts).

export function App({ contextLoader }: { contextLoader?: () => Promise<SenderContext> }) {
  const state = useSession();
  return (
    <ToastProvider>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/signed-out" element={<SignedOut offerAccountSwitch product={AUTH_PRODUCTS.sign} />} />
        {/* Personal (Free) — the landing after the owner closed the account (no session). */}
        <Route path="/account-closed" element={<AccountClosedPage />} />
        {/* Aramo Sign launch — public self-service signup (session-less). */}
        <Route path="/signup" element={<SignupPage />} />
        <Route path="/signup/verify" element={<SignupVerifyPage />} />
        {/* Aramo Sign Personal (Free) — public Personal signup (dark while the mode is off)
            and "Report this email" from any signing email (no sign-in; M-A7 §5.2). */}
        <Route path="/signup/personal" element={<PersonalSignupPage />} />
        <Route path="/report" element={<ReportPage />} />
        {/* M-A7 §3.3 — the public deletion / privacy-request page (no app, no sign-in). */}
        <Route path="/delete-account" element={<DeleteAccountPage />} />
        {/* Published legal texts (public, no sign-in): latest and exact versions. */}
        <Route path="/legal" element={lazyPage(<LegalIndexPage />)} />
        <Route path="/legal/terms" element={lazyPage(<TermsIndexPage />)} />
        <Route path="/help" element={lazyPage(<HelpPage />)} />
        <Route path="/legal/third-party-notices" element={lazyPage(<ThirdPartyNoticesPage />)} />
        <Route path="/legal/:slug" element={lazyPage(<LegalDocumentPage />)} />
        <Route path="/legal/:slug/:version" element={lazyPage(<LegalDocumentPage />)} />
        <Route path="/legal/*" element={lazyPage(<LegalNotFound />)} />
        {/* Domain-Enforcement P3 §5 — the IT administrator's delegate link
            (session-less; the token is in the URL fragment). */}
        <Route path="/domain-verification" element={<DomainDelegatePage />} />
        {/* Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-8 — the public API page (no session). */}
        <Route path="/developers" element={<DevelopersPage />} />
        {/* R-2 — the consent page: any signed-in Sign user; the server decides what is allowed. */}
        <Route
          path="/sign/oauth/authorize"
          element={
            <RouteGuard sessionStateOverride={state}>
              {state.status === 'authenticated' ? <OAuthConsentPage /> : null}
            </RouteGuard>
          }
        />
        {/* Sign Unified Product S-7 — "Waiting for me": a recipient right, open to
            any signed-in Sign user (with or without a Sign role). */}
        <Route
          path="/inbox"
          element={
            <RouteGuard sessionStateOverride={state}>
              {state.status === 'authenticated' ? <InboxPage /> : null}
            </RouteGuard>
          }
        />
        <Route
          path="*"
          element={
            <RouteGuard sessionStateOverride={state}>
              {state.status === 'authenticated' ? <Authenticated scopes={state.session.scopes} {...(contextLoader !== undefined ? { contextLoader } : {})} /> : null}
            </RouteGuard>
          }
        />
      </Routes>
    </ToastProvider>
  );
}

function Authenticated({ scopes, contextLoader }: { scopes: readonly string[]; contextLoader?: () => Promise<SenderContext> }) {
  const ctx = useSenderContext(contextLoader);
  if (ctx.status === 'loading') return <FullState title="Opening Aramo Sign…" />;
  if (ctx.status === 'not_entitled')
    return (
      <FullState title="Aramo Sign isn’t part of your plan" testId="state-not-entitled">
        Your organization doesn’t have the Aramo Sign subscription. An organization admin can ask to add it.
      </FullState>
    );
  // Aramo Sign launch (Journey A) — the organization owner of an entitled tenant
  // who holds no Sign access yet sets the organization up here. ROLES-1 PR-2
  // (§3.4): plan management is sign:billing:manage only (the organization owner).
  if (ctx.status === 'no_access' && scopes.includes('sign:billing:manage'))
    return (
      <div className="sg sg-center" data-testid="state-setup">
        <div className="sg-state" style={{ maxWidth: 760, textAlign: 'left' }}>
          <div className="sg-state__mark">S</div>
          <h1 className="sg-h1">Set up Aramo Sign for your organization</h1>
          <div className="sg-lede" style={{ marginBottom: 16 }}>
            Choose a plan to start sending documents for signature. As the organization owner, you manage the plan.
          </div>
          {/* Domain-Enforcement P3 §4 — a new subscription needs the organization's
              verified (authoritative) email domain, and this owner cannot reach
              Settings yet, so the Domain card sits above the plans. */}
          {scopes.includes('tenant:admin:domain') ? (
            <div style={{ marginBottom: 16 }}>
              <DomainCard />
            </div>
          ) : null}
          <BillingPanel onSending={ctx.retry} />
          <div style={{ marginTop: 16 }}>
            <Btn onClick={() => void logout()}>Sign out</Btn>
          </div>
        </div>
      </div>
    );
  if (ctx.status === 'no_access')
    return (
      <FullState title="You don’t have access to Aramo Sign" testId="state-no-access">
        Your organization has Aramo Sign, but your account has no Sign role. Ask an organization admin for access.
        <div style={{ marginTop: 14 }}>
          <a href="/inbox">Documents sent to you for signature</a>
        </div>
      </FullState>
    );
  if (ctx.status === 'error')
    return (
      <FullState title="We couldn’t open Aramo Sign">
        {ctx.message}
        <div style={{ marginTop: 14 }}>
          <Btn variant="primary" onClick={ctx.retry}>
            Try again
          </Btn>
        </div>
      </FullState>
    );
  return (
    <WorkspaceProvider ctx={ctx.ctx}>
      <Routes>
        <Route path="/" element={<Navigate to={`/${ctx.ctx.workspace}`} replace />} />
        <Route path="/sign/*" element={<Gate expected="sign" actual={ctx.ctx.workspace} scopes={scopes} />} />
        <Route path="/personal/*" element={<Gate expected="personal" actual={ctx.ctx.workspace} scopes={scopes} />} />
        <Route path="*" element={<Navigate to={`/${ctx.ctx.workspace}`} replace />} />
      </Routes>
    </WorkspaceProvider>
  );
}

function Gate({ expected, actual, scopes }: { expected: Workspace; actual: Workspace; scopes: readonly string[] }) {
  if (expected !== actual) return <Navigate to={`/${actual}`} replace />;
  const shell = (
    <ConsoleShell scopes={scopes}>
      {/* The current legal documents must be accepted before using the workspace (Personal:
          the Personal documents; ToS v2.0 — Business: the Aramo Sign Terms of Service). The
          backend decides what is pending (nothing for Business until v2.0 is effective). */}
      <LegalAcceptanceGate />
      {/* Privacy Notice 1.1 E-6 — a dismissible notice of an upcoming legal-document version (every account). */}
      <LegalChangeNotice />
      {/* M-A16 §4 — "Save to my Aramo inbox" handed off from the web signing page. */}
      <PendingInboxClaim />
      <Routes>
        <Route index element={<Dashboard />} />
        {/* LIST-MODEL-1 LM-3 — the ONE Agreements list: every view (Drafts, In progress, Completed,
            Deleted) and a folder are states of it, filtered and paged by the server. */}
        <Route path="envelopes" element={<AgreementsList />} />
        <Route path="envelopes/new" element={<NewEnvelope />} />
        <Route path="envelopes/sign-document" element={<NewEnvelope mode="self" />} />
        {/* Retention and Purge — the Deleted folder is the Deleted view now; old links land there. */}
        <Route path="envelopes/deleted" element={<Navigate to={`/${expected}/envelopes?view=deleted`} replace />} />
        <Route path="envelopes/:id" element={<EnvelopeDetail />} />
        {/* SIGN-FREE-PARITY-1 S7 — the user's own folders. */}
        <Route path="folders" element={<FoldersPage />} />
        <Route path="folders/:id" element={<FolderPage />} />
        <Route path="envelopes/:id/edit" element={<EnvelopeWizard />} />
        <Route path="envelopes/:id/prepare" element={<EnvelopeWizard prepare />} />
        <Route path="envelopes/:id/sent" element={<EnvelopeSent />} />
        <Route path="envelopes/:id/activity" element={<EnvelopeActivity />} />
        <Route path="documents" element={<DocumentsPage />} />
        <Route path="activity" element={<ActivityPage />} />
        <Route path="settings" element={<Navigate to="personal" replace />} />
        <Route path="settings/:section" element={<SettingsPage scopes={scopes} />} />
        {/* LIST-MODEL-1 LM-5 (L-3 b) — "Waiting for me" is folded into Agreements; its old address
            opens Agreements · Action required (received documents to sign). */}
        <Route path="inbox" element={<Navigate to={`/${expected}/envelopes?${homeCardParams('needs_signature')}`} replace />} />
        {/* TEMPLATE-PRODUCT-1 §8.1 — Templates for both workspaces (Personal: own Studio). */}
        <Route path="templates/*" element={<TemplatesPage />} />
        {/* FORMS-1 R-8 — published forms (the page shows the unavailable state without features.forms). */}
        <Route path="forms/*" element={<FormsPage />} />
        {expected === 'sign' ? (
          <>
            <Route path="contacts" element={<ContactsPage />} />
            {/* Feature-Parity §1.13 — organization reports while sign.reports is available; the summary page otherwise. */}
            <Route path="reports" element={<ReportsRoute />} />
            {/* Sign Feature-Parity §1.21 — custom roles (dark: sign.custom_roles; the page shows the unavailable state). */}
            <Route path="roles" element={<CustomRolesPage />} />
          </>
        ) : null}
        <Route path="*" element={<Navigate to={`/${expected}`} replace />} />
      </Routes>
    </ConsoleShell>
  );
  // Personal (Free) — a closed account opens on the "Your account is closed" notice.
  return expected === 'personal' ? <ClosedAccountGuard>{shell}</ClosedAccountGuard> : shell;
}

function FullState({ title, children, testId }: { title: string; children?: React.ReactNode; testId?: string }) {
  return (
    <div className="sg sg-center" data-testid={testId}>
      <div className="sg-state">
        <div className="sg-state__mark">S</div>
        <h1 className="sg-h1">{title}</h1>
        {children !== undefined ? <div className="sg-lede">{children}</div> : null}
        {testId !== undefined ? (
          <div style={{ marginTop: 16 }}>
            <Btn onClick={() => void logout()}>Sign out</Btn>
          </div>
        ) : null}
      </div>
    </div>
  );
}

import { useEffect, useState } from 'react';
import { Button, fetchSignInMethods, logout } from '@aramo/fe-foundation';
import { PRIVACY_REPLY_COPY } from '@aramo/sign-client';

import { errorMessage, privacyApi, type PrivacyRequestType, type PrivacyRequestView } from '../api';
import { ARAMO_SIGN_IDENTITY } from '../legal/identity';
import { DELETE_ACCOUNT_PATH, PrivacyRequestResult } from '../privacy/PrivacyRequestResult';
import { Btn, ErrorBox, Field, TextIn } from '../ui';

/** UAT DEL-06 — the same words as the app for a repeat of an open request. */
export const ALREADY_OPEN_COPY = 'You already have an open request of this type, so no new request was made.';

// Aramo-Sign-Mobile-Amendment-M-A7 §3.3 — Settings → privacy requests (the signed-in
// equivalent of /delete-account), shows the request ID and status.
// Aramo-Sign-Mobile-Amendment-M-A8 §2 — only the Personal account owner (the
// tenant_owner of a PERSONAL tenant) gets "Delete my account". A Business user's
// account is managed by their organization: no self-service delete; a "Privacy
// requests" card instead (ACCESS, EXPORT, CORRECTION, DELETION of eligible personal
// information). A Business DELETION is referred to the organization and the Aramo
// privacy team and is never executed by self-service.

// Apple Go-Live R-8 (web) — deleting an Apple-linked account first revokes the
// Apple tokens (App Store guideline 5.1.1(v)). The browser goes to sign-service's
// revoke start (top-level; the session cookie authenticates it), Apple form-posts
// back to sign-service, which revokes and returns here with `?apple_revoked=1|0`.
// Best effort: either value continues to the deletion; it is never blocked.
export const APPLE_REVOKE_START = '/v1/sign/me/apple/revoke/start';

async function defaultAppleLinked(): Promise<boolean> {
  try {
    return (await fetchSignInMethods()).some((m) => m.idp === 'apple');
  } catch {
    return false;
  }
}

/** `?apple_revoked=1|0` from the revoke round trip (read once, then cleared); null when absent. */
function takeAppleRevoked(): '1' | '0' | null {
  if (typeof window === 'undefined') return null;
  const q = new URLSearchParams(window.location.search);
  const v = q.get('apple_revoked');
  if (v === null) return null;
  q.delete('apple_revoked');
  const rest = q.toString();
  window.history.replaceState(window.history.state, '', `${window.location.pathname}${rest.length > 0 ? `?${rest}` : ''}${window.location.hash}`);
  return v === '1' ? '1' : '0';
}

export const BUSINESS_MANAGED_COPY =
  'Your organization manages this account. Contact your organization administrator to manage product access.';

export const BUSINESS_PRIVACY_TYPES: readonly { key: PrivacyRequestType; label: string; sub: string }[] = [
  { key: 'ACCESS', label: 'See my personal information', sub: 'Ask which personal information Aramo Sign holds about you.' },
  { key: 'EXPORT', label: 'Get a copy of my personal information', sub: 'Receive a copy of your Aramo Sign data.' },
  { key: 'CORRECTION', label: 'Correct my personal information', sub: 'Ask us to correct information that is wrong.' },
  {
    key: 'DELETION',
    label: 'Delete my eligible personal information',
    sub: 'Referred to your organization (it decides about documents it sent or that you received in your role) and reviewed by the Aramo privacy team. Your account stays with your organization.',
  },
];

/** ONE-EXIT-1 L-2: the line above the Personal deletion copy. */
export const DELETE_ALSO_CLOSES = 'Deleting your account also closes it: sending stops and you’re signed out on all devices.';

export function PrivacyRequestsSection({
  personal,
  loader = privacyApi.mine,
  requester = privacyApi.request,
  onDeleted = () => void logout(() => window.location.assign(DELETE_ACCOUNT_PATH)),
  appleLinked = defaultAppleLinked,
  onAppleRevoke = (url: string) => window.location.assign(url),
}: {
  personal: boolean;
  loader?: () => Promise<{ items: PrivacyRequestView[] }>;
  requester?: (t: PrivacyRequestType) => Promise<PrivacyRequestView>;
  onDeleted?: () => void;
  /** R-8 — whether this account has an Apple sign-in (Sign-in methods). */
  appleLinked?: () => Promise<boolean>;
  /** R-8 — the top-level navigation to the Apple revoke start. */
  onAppleRevoke?: (url: string) => void;
}) {
  if (!personal) return <BusinessPrivacyRequests loader={loader} requester={requester} />;
  return <PersonalDeleteAccount loader={loader} requester={requester} onDeleted={onDeleted} appleLinked={appleLinked} onAppleRevoke={onAppleRevoke} />;
}

function PersonalDeleteAccount({
  loader,
  requester,
  onDeleted,
  appleLinked,
  onAppleRevoke,
}: {
  loader: () => Promise<{ items: PrivacyRequestView[] }>;
  requester: (t: PrivacyRequestType) => Promise<PrivacyRequestView>;
  onDeleted: () => void;
  appleLinked: () => Promise<boolean>;
  onAppleRevoke: (url: string) => void;
}) {
  const [items, setItems] = useState<PrivacyRequestView[] | null>(null);
  // R-8 — back from the Apple revoke round trip: the user already confirmed, so the
  // confirmation is kept and the deletion is offered again (never blocked).
  const [appleRevoked] = useState(takeAppleRevoked);
  const [typed, setTyped] = useState(appleRevoked !== null ? 'DELETE' : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<PrivacyRequestView | null>(null);

  useEffect(() => {
    let live = true;
    loader()
      .then((r) => live && setItems(r.items))
      .catch(() => live && setItems([]));
    return () => {
      live = false;
    };
  }, []);

  const open = (items ?? []).find((r) => r.request_type === 'DELETION' && r.completed_at === null) ?? null;
  const shown = created ?? open;

  const submit = async () => {
    setBusy(true);
    setError(null);
    if (appleRevoked === null && (await appleLinked())) {
      const params = new URLSearchParams({ return: window.location.pathname });
      onAppleRevoke(`${APPLE_REVOKE_START}?${params.toString()}`);
      return;
    }
    try {
      const r = await requester('DELETION');
      setCreated(r);
      setItems((prev) => [r, ...(prev ?? []).filter((x) => x.reference !== r.reference)]);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="sg-card" data-testid="settings-privacy-requests">
      <div className="sg-card__head">Delete account / privacy requests</div>
      <div className="sg-card__body sg-grid" style={{ gap: 12 }}>
        <div data-testid="privacy-personal-copy">
          {/* ONE-EXIT-1 OE-4 / L-2 — Delete is the one way to leave; say that it closes the account too. */}
          <p style={{ margin: '0 0 8px' }} data-testid="delete-also-closes">
            {DELETE_ALSO_CLOSES}
          </p>
          <p style={{ margin: '0 0 8px' }}>When you confirm deletion of your Aramo Sign personal account, Aramo processes the request automatically:</p>
          <ul style={{ margin: 0, paddingLeft: 20 }}>
            <li>your account is closed: sending stops and you can’t open or download your documents afterwards, so download what you want to keep first;</li>
            <li>your saved signatures and initials, contacts, notifications, device registrations and unsent drafts with their files are deleted;</li>
            <li>your active sessions are revoked and your Aramo sign-in is removed (your Google, Microsoft or Apple account itself is not affected);</li>
            <li>certain records may be retained for legitimate legal, security and compliance purposes, as described in the Privacy Notice: signed agreements and their evidence, legal acceptances, security records, abuse reports, and minimal account and request records. Each is listed with your request.</li>
          </ul>
        </div>
        {shown !== null ? (
          <>
            <PrivacyRequestResult request={shown} testId="settings-privacy-result" />
            {created !== null ? (
              <div>
                <Btn onClick={onDeleted}>Sign out</Btn>
              </div>
            ) : null}
          </>
        ) : (
          <>
            {appleRevoked !== null ? (
              <div className="sg-note" role="status" data-testid="privacy-apple-revoked">
                {appleRevoked === '1'
                  ? 'Aramo’s access to your Apple ID was removed. Select Delete my account to finish.'
                  : 'We couldn’t reach Apple to remove Aramo’s access to your Apple ID. You can still delete your account, and remove Aramo in your Apple ID settings (Sign in with Apple).'}
              </div>
            ) : null}
            <Field label="Type DELETE to confirm" htmlFor="privacy-delete-confirm">
              <TextIn id="privacy-delete-confirm" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} disabled={busy} />
            </Field>
            {error !== null ? <ErrorBox>{error}</ErrorBox> : null}
            <div>
              <Btn variant="danger" disabled={busy || typed !== 'DELETE'} onClick={() => void submit()}>
                {busy ? 'Sending…' : 'Delete my account'}
              </Btn>
            </div>
          </>
        )}
        {/* P0-HONESTY-1 H-6 — how the reply comes (one shared line, web + app). */}
        <p className="sg-help" style={{ margin: 0 }} data-testid="privacy-reply-copy">
          {PRIVACY_REPLY_COPY}
        </p>
        <p className="sg-help" style={{ margin: 0 }}>
          To see, copy or correct your data, or to check a request without signing in, use <a href={DELETE_ACCOUNT_PATH}>sign.aramo.ai/delete-account</a>.
        </p>
      </div>
    </section>
  );
}

/** M-A8 §2.1/§2.2 — a Business user: organization-managed; privacy requests only. */
function BusinessPrivacyRequests({
  loader,
  requester,
}: {
  loader: () => Promise<{ items: PrivacyRequestView[] }>;
  requester: (t: PrivacyRequestType) => Promise<PrivacyRequestView>;
}) {
  const [items, setItems] = useState<PrivacyRequestView[] | null>(null);
  const [type, setType] = useState<PrivacyRequestType>('ACCESS');
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<PrivacyRequestView | null>(null);
  const [alreadyOpen, setAlreadyOpen] = useState(false);

  useEffect(() => {
    let live = true;
    loader()
      .then((r) => live && setItems(r.items))
      .catch(() => live && setItems([]));
    return () => {
      live = false;
    };
  }, []);

  const openRequests = (items ?? []).filter((r) => r.completed_at === null);
  const needsConfirm = type === 'DELETION';

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await requester(type);
      // UAT DEL-06 — one open request per type: a repeat answers the open one (same ID).
      setAlreadyOpen((items ?? []).some((x) => x.completed_at === null && x.reference === r.reference));
      setCreated(r);
      setTyped('');
      setItems((prev) => [r, ...(prev ?? []).filter((x) => x.reference !== r.reference)]);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="sg-card" data-testid="settings-privacy-requests">
      <div className="sg-card__head">Privacy requests</div>
      <div className="sg-card__body sg-grid" style={{ gap: 12 }}>
        <p style={{ margin: 0 }} data-testid="privacy-business-managed">
          {BUSINESS_MANAGED_COPY}
        </p>
        <p className="sg-help" style={{ margin: 0 }}>
          You can still ask the Aramo privacy team to see, copy, correct or delete your eligible personal information. Aramo stays responsible for
          your request: if your organization doesn’t act, write to {ARAMO_SIGN_IDENTITY.privacyEmail}.
        </p>
        {created !== null && alreadyOpen ? (
          <p className="sg-note" role="status" style={{ margin: 0 }} data-testid="settings-privacy-already-open">
            {ALREADY_OPEN_COPY}
          </p>
        ) : null}
        {created !== null ? <PrivacyRequestResult request={created} testId="settings-privacy-result" /> : null}
        <div role="radiogroup" aria-label="Privacy request" className="sg-grid" style={{ gap: 6 }}>
          {BUSINESS_PRIVACY_TYPES.map((t) => (
            <Button
              key={t.key}
              unstyled
              role="radio"
              aria-checked={type === t.key}
              className="sg-settings-row"
              style={{ alignItems: 'flex-start', textAlign: 'left', background: 'none', border: 0, padding: '4px 0', cursor: 'pointer' }}
              onClick={() => {
                setType(t.key);
                setError(null);
              }}
              data-testid={`settings-privacy-type-${t.key}`}
            >
              <span aria-hidden="true">{type === t.key ? '◉' : '○'}</span>
              <span>
                <strong>{t.label}</strong>
                <span className="sg-help" style={{ display: 'block', margin: 0 }}>
                  {t.sub}
                </span>
              </span>
            </Button>
          ))}
        </div>
        {needsConfirm ? (
          <Field label="Type DELETE to confirm" htmlFor="privacy-delete-confirm">
            <TextIn id="privacy-delete-confirm" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} disabled={busy} />
          </Field>
        ) : null}
        {error !== null ? <ErrorBox>{error}</ErrorBox> : null}
        <div>
          <Btn disabled={busy || (needsConfirm && typed !== 'DELETE')} onClick={() => void submit()} data-testid="settings-privacy-send">
            {busy ? 'Sending…' : 'Send privacy request'}
          </Btn>
        </div>
        {openRequests.length > 0 && created === null ? (
          <div className="sg-help" style={{ margin: 0 }} data-testid="settings-privacy-open">
            Open requests: {openRequests.map((r) => `${r.reference} (${r.status_label})`).join(' · ')}
          </div>
        ) : null}
        {/* P0-HONESTY-1 H-6 — how the reply comes (one shared line, web + app). */}
        <p className="sg-help" style={{ margin: 0 }} data-testid="privacy-reply-copy">
          {PRIVACY_REPLY_COPY}
        </p>
        <p className="sg-help" style={{ margin: 0 }}>
          To check a request without signing in, use <a href={DELETE_ACCOUNT_PATH}>sign.aramo.ai/delete-account</a>.
        </p>
      </div>
    </section>
  );
}

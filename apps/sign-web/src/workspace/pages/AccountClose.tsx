import { useEffect, useState, type ReactNode } from 'react';
import { logout } from '@aramo/fe-foundation';

import { accountApi, type AccountStatus } from '../api';
import { Btn } from '../ui';
import { DELETE_ACCOUNT_PATH } from '../privacy/PrivacyRequestResult';

// Aramo Sign Personal (Free) — the closed-account state. An account closed by an operator,
// closed by its owner before ONE-EXIT-1, or passing through deletion opens on "Your account is
// closed" instead of the workspace; /account-closed is the public landing after sign-out.
// ONE-EXIT-1 (LOCKED) OE-1/OE-2: the self-service "Close account" form is gone — Settings →
// Delete account is the one way to leave, on web and in the app (M-A7 §3.2 "replaced by").
// The copy states only implemented behavior (Lead 2026-10-22): no fixed-date deletion promise.

export const ACCOUNT_CLOSED_PATH = '/account-closed';
const PRIVACY_NOTICE = '/legal/privacy';
const PRIVACY_EMAIL = 'privacy@aramo.ai';

function useAccountStatus(loader: () => Promise<AccountStatus>): AccountStatus | null {
  const [status, setStatus] = useState<AccountStatus | null>(null);
  // Loaded once per mount (the loader is a seam for tests, not a dependency).
  useEffect(() => {
    let live = true;
    loader()
      .then((s) => live && setStatus(s))
      .catch(() => live && setStatus(null));
    return () => {
      live = false;
    };
  }, []);
  return status;
}

/** A closed Personal account opens on this notice instead of the workspace. */
export function ClosedAccountGuard({ children, loader = accountApi.status }: { children: ReactNode; loader?: () => Promise<AccountStatus> }) {
  const status = useAccountStatus(loader);
  if (status?.closed === true) return <AccountClosedNotice signedIn />;
  return <>{children}</>;
}

export function AccountClosedNotice({ signedIn = false }: { signedIn?: boolean }) {
  return (
    <div className="sg sg-center" data-testid="state-account-closed">
      <div className="sg-state">
        <div className="sg-state__mark">S</div>
        <h1 className="sg-h1">Your account is closed</h1>
        <div className="sg-lede">
          Your Aramo Sign personal account is closed and can no longer send documents. Requests you already sent stay open for their signers, and signers
          who received a completed copy keep it. We keep the records we are required to keep — signed records and their evidence, and legal-acceptance and
          security records — and delete other data under our retention program, as described in the{' '}
          <a href={PRIVACY_NOTICE} target="_blank" rel="noopener noreferrer">
            Privacy Notice
          </a>
          . Closing is not deletion: to delete your data, request it at <a href={DELETE_ACCOUNT_PATH}>sign.aramo.ai/delete-account</a> or email{' '}
          <a href={`mailto:${PRIVACY_EMAIL}`}>{PRIVACY_EMAIL}</a>.
        </div>
        <div style={{ marginTop: 16 }}>
          {signedIn ? <Btn onClick={() => void logout(() => window.location.assign(ACCOUNT_CLOSED_PATH))}>Sign out</Btn> : <a href="/login">Back to sign in</a>}
        </div>
      </div>
    </div>
  );
}

/** Public landing after closing (no session). */
export function AccountClosedPage() {
  return <AccountClosedNotice />;
}

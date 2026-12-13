import { useEffect, useMemo, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { CONSENT_COPY, consentRefusalMessage, scopeLines } from '@aramo/sign-client';

import { refusalReason } from '../api';
import { navigateTo } from '../cloud-storage-api';
import { oauthApi, type AuthorizeDescription } from '../integrations-api';
import { Btn, ErrorBox, Loading } from '../ui';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-2 — the consent page
// (/sign/oauth/authorize). The signed-in user sees which application asks, for which
// organization, what it may do (in plain words) and that it can never sign for them, then
// chooses Allow or Cancel. The server re-checks everything on the decision and says where the
// browser goes next (the application's redirect URI with a code, or access_denied).

// MCP Phase 2 (R-3) — `resource` (RFC 8707) is carried too: it decides the tokens' audience.
const PARAMS = ['response_type', 'client_id', 'redirect_uri', 'scope', 'state', 'code_challenge', 'code_challenge_method', 'resource'] as const;

export function OAuthConsentPage() {
  const { search } = useLocation();
  const params = useMemo(() => {
    const q = new URLSearchParams(search);
    const out: Record<string, string> = {};
    for (const k of PARAMS) {
      const v = q.get(k);
      if (v !== null) out[k] = v;
    }
    return out;
  }, [search]);
  const [desc, setDesc] = useState<AuthorizeDescription | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    oauthApi.describe(new URLSearchParams(params).toString()).then(
      (d) => {
        if (live) setDesc(d);
      },
      (e: unknown) => {
        if (live) setRefusal(consentRefusalMessage(refusalReason(e) ?? undefined));
      },
    );
    return () => {
      live = false;
    };
  }, [params]);

  const decide = async (decision: 'allow' | 'cancel') => {
    setBusy(true);
    try {
      const r = await oauthApi.decide(params, decision);
      navigateTo(r.redirect_to);
    } catch (e) {
      setRefusal(consentRefusalMessage(refusalReason(e) ?? undefined));
      setBusy(false);
    }
  };

  return (
    <main className="sg-page" style={{ maxWidth: 520, margin: '48px auto' }} data-testid="oauth-consent">
      {refusal !== null ? (
        <ErrorBox>
          <span data-testid="oauth-consent-refusal">{refusal}</span>
        </ErrorBox>
      ) : desc === null ? (
        <Loading />
      ) : (
        <section className="sg-card">
          <div className="sg-card__body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <h1 className="sg-h1" style={{ margin: 0 }}>
              {CONSENT_COPY.title(desc.application.name)}
            </h1>
            <div className="sg-muted" data-testid="oauth-consent-publisher">
              {CONSENT_COPY.publisher(desc.application.publisher)}
            </div>
            {desc.application.description !== null ? <p style={{ margin: 0 }}>{desc.application.description}</p> : null}
            <p style={{ margin: 0 }}>{CONSENT_COPY.intro(desc.organization.name)}</p>
            <ul data-testid="oauth-consent-scopes" style={{ margin: 0, paddingLeft: 20 }}>
              {scopeLines(desc.scopes).map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
            <p style={{ margin: 0 }}>
              <strong>{CONSENT_COPY.never}</strong>
            </p>
            <p className="sg-muted" style={{ margin: 0 }}>
              {CONSENT_COPY.revokeHint}
            </p>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <Btn disabled={busy} onClick={() => void decide('cancel')} data-testid="oauth-consent-cancel">
                {CONSENT_COPY.cancel}
              </Btn>
              <Btn variant="primary" disabled={busy} onClick={() => void decide('allow')} data-testid="oauth-consent-allow">
                {CONSENT_COPY.allow}
              </Btn>
            </div>
          </div>
        </section>
      )}
    </main>
  );
}

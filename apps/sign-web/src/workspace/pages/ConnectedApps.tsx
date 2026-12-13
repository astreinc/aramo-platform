import { useCallback, useEffect, useState } from 'react';
import { CONNECTED_APPS_COPY, connectedAppMeta, scopeLines, type ConnectedAppView } from '@aramo/sign-client';
import { useToast } from '@aramo/fe-foundation';

import { errorMessage } from '../api';
import { connectedAppsApi } from '../integrations-api';
import { Btn, Empty, ErrorBox, Loading } from '../ui';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-11 — Settings → Connected apps: the
// applications the signed-in user allowed to use Aramo Sign as them, with Disconnect (which
// revokes the grant at once). Every Business user; the words live in @aramo/sign-client.

export function ConnectedAppsSection() {
  const { show: toast } = useToast();
  const [items, setItems] = useState<ConnectedAppView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    connectedAppsApi.list().then(setItems, (e: unknown) => setError(errorMessage(e)));
  }, []);
  useEffect(load, [load]);

  const disconnect = async (app: ConnectedAppView) => {
    setBusy(true);
    try {
      await connectedAppsApi.disconnect(app.id);
      toast(CONNECTED_APPS_COPY.disconnected(app.application.name));
      setConfirming(null);
      load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="sg-card" data-testid="connected-apps">
      <div className="sg-card__body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div>
          <strong>{CONNECTED_APPS_COPY.title}</strong>
          <div className="sg-muted">{CONNECTED_APPS_COPY.intro}</div>
        </div>
        {error !== null ? <ErrorBox>{error}</ErrorBox> : null}
        {items === null && error === null ? <Loading /> : null}
        {items !== null && items.length === 0 ? <Empty title={CONNECTED_APPS_COPY.empty} /> : null}
        {items?.map((app) => (
          <div key={app.id} className="sg-row" style={{ display: 'flex', flexDirection: 'column', gap: 6, borderTop: '1px solid var(--sg-line, #e5e7eb)', paddingTop: 10 }} data-testid="connected-app">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <strong>{app.application.name}</strong>
              {app.application.publisher !== null ? <span className="sg-muted">{app.application.publisher}</span> : null}
              <Btn size="sm" style={{ marginLeft: 'auto' }} disabled={busy} onClick={() => setConfirming(app.id)} aria-label={`${CONNECTED_APPS_COPY.disconnect} ${app.application.name}`}>
                {CONNECTED_APPS_COPY.disconnect}
              </Btn>
            </div>
            <div className="sg-muted">{connectedAppMeta(app)}</div>
            <ul style={{ margin: 0, paddingLeft: 20 }}>
              {scopeLines(app.scopes).map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
            {confirming === app.id ? (
              <div role="alertdialog" aria-label={`${CONNECTED_APPS_COPY.disconnect} ${app.application.name}`} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <span>{CONNECTED_APPS_COPY.confirm(app.application.name)}</span>
                <Btn size="sm" variant="danger" disabled={busy} onClick={() => void disconnect(app)} data-testid="connected-app-disconnect-confirm">
                  {CONNECTED_APPS_COPY.disconnect}
                </Btn>
                <Btn size="sm" disabled={busy} onClick={() => setConfirming(null)}>
                  Keep
                </Btn>
              </div>
            ) : null}
          </div>
        ))}
      </div>
    </section>
  );
}

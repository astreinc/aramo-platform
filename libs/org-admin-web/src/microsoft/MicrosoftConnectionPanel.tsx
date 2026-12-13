import { ApiError, safeErrorMessage } from '@aramo/fe-foundation';
import type { OrgMicrosoftStatusResponseV1, OrgSharePointSiteV1 } from '@aramo/org-connections';
import { useCallback, useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { OrgModal } from '../ui/OrgPage';

import { microsoftApi, type MicrosoftApi } from './microsoft-api';
import {
  MICROSOFT_WORDS as W,
  microsoftReasonText,
  microsoftReturnNotice,
  microsoftReturnOf,
  withoutMicrosoftReturn,
  type MicrosoftPanelState,
} from './microsoft-words';

import '../ui/org-ui.css';
import './microsoft.css';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-6 — the ONE organization
// Microsoft 365 panel, rendered by Org Home (section "Microsoft 365", group shared) and by Sign
// Settings → Integrations (R-9: Business organizations without an Aramo address manage it there).
// Every rule is the server's: `available` (R-8 ORG_MICROSOFT_ENABLED) and `can_manage`
// (tenant:admin:integrations) come from GET /v1/org/microsoft; the panel never derives them.
//
// Microsoft trips are full-page: Connect → consent_url; Add SharePoint site → sign_in_url (the
// one-time delegated grant); both come back through org-service's callback with
// ?microsoft=<outcome>[&reason=<code>] (microsoft-words.ts), shown once, then re-read from GET.

export interface MicrosoftConnectionPanelProps {
  /** Test seam — the org-service Microsoft API. */
  readonly api?: MicrosoftApi;
  /** Test seam — the full-page trip to Microsoft. */
  readonly go?: (url: string) => void;
}

type Removal =
  | { readonly kind: 'disconnect'; readonly manual_removal: string }
  | { readonly kind: 'site'; readonly name: string; readonly sign_in_url: string; readonly manual_removal: string };

type Confirm = { readonly kind: 'disconnect' } | { readonly kind: 'site'; readonly site: OrgSharePointSiteV1 };

function defaultGo(url: string): void {
  window.location.assign(url);
}

/** The server's refusal reason in words when known, otherwise its safe message. */
export function microsoftErrorText(err: unknown): string {
  if (err instanceof ApiError) {
    const reason = typeof err.details?.['reason'] === 'string' ? (err.details['reason'] as string) : null;
    const known = microsoftReasonText(reason);
    if (known !== null) return known;
  }
  return safeErrorMessage(err, W.generic_error);
}

function stateOf(status: OrgMicrosoftStatusResponseV1): MicrosoftPanelState {
  return status.connection?.status ?? 'NONE';
}

function siteState(s: OrgSharePointSiteV1): keyof typeof W.site_state {
  if (s.revoked_at !== null) return 'removed';
  return s.granted ? 'granted' : 'waiting';
}

const STATE_PILL: Record<MicrosoftPanelState, string> = {
  NONE: 'ox-pill--disabled',
  PENDING: 'ox-pill--warn',
  CONNECTED: 'ox-pill--active',
  REVOKED: 'ox-pill--disabled',
};
const SITE_PILL: Record<keyof typeof W.site_state, string> = {
  granted: 'ox-pill--active',
  waiting: 'ox-pill--warn',
  removed: 'ox-pill--disabled',
};

function Switch({ checked, label, disabled, onChange, testId }: { readonly checked: boolean; readonly label: string; readonly disabled: boolean; readonly onChange?: (next: boolean) => void; readonly testId: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="oxm-switch"
      disabled={disabled}
      data-testid={testId}
      onClick={() => onChange?.(!checked)}
    >
      <span className="oxm-switch__knob" aria-hidden="true" />
    </button>
  );
}

export function MicrosoftConnectionPanel({ api = microsoftApi, go = defaultGo }: MicrosoftConnectionPanelProps = {}) {
  const location = useLocation();
  const navigate = useNavigate();
  // The return from Microsoft: read once on arrival, then removed from the address.
  const [returned] = useState(() => microsoftReturnOf(location.search));
  const [notice, setNotice] = useState<{ readonly ok: boolean; readonly text: string } | null>(() => (returned !== null ? microsoftReturnNotice(returned) : null));
  useEffect(() => {
    if (returned === null) return;
    navigate(`${location.pathname}${withoutMicrosoftReturn(location.search)}${location.hash}`, { replace: true });
    // Once, on arrival.
  }, []);

  const [status, setStatus] = useState<OrgMicrosoftStatusResponseV1 | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [siteUrl, setSiteUrl] = useState('');
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [removal, setRemoval] = useState<Removal | null>(null);

  const load = useCallback(() => {
    setLoadError(false);
    api.status().then(
      (s) => setStatus(s),
      () => setLoadError(true),
    );
  }, [api]);
  useEffect(load, [load]);

  /** Run one action; on success re-read the status (the server is the truth). */
  const run = async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      load();
    } catch (e) {
      setError(microsoftErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (status === null) {
    if (loadError) {
      return (
        <div className="ox-alert ox-alert--error oxm-row" role="alert" data-testid="microsoft-load-error">
          <span style={{ flex: 1 }}>{W.load_failed}</span>
          <button type="button" className="ox-btn ox-btn--secondary ox-btn--sm" onClick={load}>
            {W.retry}
          </button>
        </div>
      );
    }
    return (
      <div className="ox-muted" aria-busy="true" data-testid="microsoft-loading">
        {W.loading}
      </div>
    );
  }

  const noticeEl =
    notice !== null ? (
      <div role="status" className={`ox-alert ${notice.ok ? 'ox-alert--info' : 'ox-alert--warn'}`} data-testid="microsoft-notice">
        {notice.text}
      </div>
    ) : null;

  if (!status.available) {
    return (
      <div className="oxm-stack" data-testid="microsoft-panel">
        {noticeEl}
        <section className="ox-card" data-testid="microsoft-not-available">
          <div className="ox-card__head">
            <div>
              <h2 className="ox-card__title">
                {W.title} <span className="ox-badge" style={{ marginLeft: 6, verticalAlign: 'middle' }}>{W.not_available_title}</span>
              </h2>
              <p className="ox-card__sub">{W.not_available_text}</p>
            </div>
          </div>
        </section>
      </div>
    );
  }

  const manage = status.can_manage;
  const state = stateOf(status);
  const connection = status.connection;
  const connected = state === 'CONNECTED' && connection !== null;
  const sites = connection?.sites ?? [];

  const doConnect = () =>
    void run(async () => {
      const { consent_url } = await api.connect();
      go(consent_url);
    });
  const doAddSite = () =>
    void run(async () => {
      const { sign_in_url } = await api.addSite({ site_url: siteUrl.trim() });
      setSiteUrl('');
      go(sign_in_url);
    });
  const doSignInAgain = (s: OrgSharePointSiteV1) =>
    void run(async () => {
      const { sign_in_url } = await api.addSite({ site_url: s.site_url });
      go(sign_in_url);
    });
  const doConfirm = () => {
    const c = confirm;
    setConfirm(null);
    if (c === null) return;
    if (c.kind === 'disconnect') {
      void run(async () => {
        const out = await api.disconnect();
        setRemoval({ kind: 'disconnect', manual_removal: out.manual_removal });
      });
    } else {
      void run(async () => {
        const out = await api.removeSite(c.site.site_id);
        setRemoval({ kind: 'site', name: c.site.display_name, sign_in_url: out.sign_in_url, manual_removal: out.manual_removal });
      });
    }
  };

  return (
    <div className="oxm-stack" data-testid="microsoft-panel">
      {noticeEl}
      {error !== null ? (
        <div role="alert" className="ox-alert ox-alert--error" data-testid="microsoft-error">
          {error}
        </div>
      ) : null}

      <section className="ox-card" aria-labelledby="oxm-connection-title" data-testid="microsoft-connection">
        <div className="ox-card__head">
          <div>
            <h2 id="oxm-connection-title" className="ox-card__title">
              {W.title}
            </h2>
            <p className="ox-card__sub">{W.intro}</p>
          </div>
        </div>
        <div className="ox-card__body oxm-stack">
          <div className="oxm-row">
            <span className="ox-label">{W.status_label}</span>
            <span className={`ox-pill ${STATE_PILL[state]}`} data-testid="microsoft-status">
              {W.status[state]}
            </span>
            {connected && connection.ms_tenant_id !== null ? <span className="ox-faint ox-mono">{W.ms_tenant(connection.ms_tenant_id)}</span> : null}
          </div>
          {!manage ? (
            <div className="ox-alert ox-alert--info" data-testid="microsoft-read-only">
              {W.read_only}
            </div>
          ) : connected ? (
            <div className="oxm-row">
              <button type="button" className="ox-btn ox-btn--danger ox-btn--sm" disabled={busy} onClick={() => setConfirm({ kind: 'disconnect' })} data-testid="microsoft-disconnect">
                {W.disconnect}
              </button>
            </div>
          ) : (
            <div className="oxm-stack">
              <span className="ox-hint">{W.connect_help}</span>
              <div className="oxm-row">
                <button type="button" className="ox-btn ox-btn--primary" disabled={busy} onClick={doConnect} data-testid="microsoft-connect">
                  {state === 'PENDING' ? W.connect_again : W.connect}
                </button>
              </div>
            </div>
          )}
          {removal?.kind === 'disconnect' ? (
            <div className="ox-alert ox-alert--warn oxm-stack" role="status" data-testid="microsoft-disconnected">
              <strong>{W.disconnected_title}</strong>
              <span>{W.disconnected_text}</span>
              <span data-testid="microsoft-manual-removal">{removal.manual_removal}</span>
              <div className="oxm-row">
                <button type="button" className="ox-btn ox-btn--secondary ox-btn--sm" onClick={() => setRemoval(null)}>
                  {W.done}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </section>

      {connected ? (
        <section className="ox-card" aria-labelledby="oxm-products-title" data-testid="microsoft-products">
          <div className="ox-card__head">
            <div>
              <h2 id="oxm-products-title" className="ox-card__title">
                {W.products_title}
              </h2>
            </div>
          </div>
          <div className="ox-card__body oxm-stack">
            <div className="oxm-product">
              <div className="oxm-product__text">
                <strong>{W.product_sign}</strong>
                <span className="ox-hint">{W.product_sign_help}</span>
              </div>
              <span className="ox-muted">{connection.sign_enabled ? W.on : W.off}</span>
              <Switch
                checked={connection.sign_enabled}
                label={W.product_sign}
                disabled={!manage || busy}
                testId="microsoft-product-sign"
                onChange={(next) => void run(async () => void (await api.setProducts({ sign_enabled: next })))}
              />
            </div>
            <div className="oxm-product">
              <div className="oxm-product__text">
                <strong>{W.product_ats}</strong>
              </div>
              <span className="ox-badge">{W.coming_later}</span>
              <Switch checked={false} label={`${W.product_ats} · ${W.coming_later}`} disabled testId="microsoft-product-ats" />
            </div>
          </div>
        </section>
      ) : null}

      {connected ? (
        <section className="ox-card" aria-labelledby="oxm-sites-title" data-testid="microsoft-sites">
          <div className="ox-card__head">
            <div>
              <h2 id="oxm-sites-title" className="ox-card__title">
                {W.sites_title}
              </h2>
              <p className="ox-card__sub">{W.sites_help}</p>
            </div>
          </div>
          <div className="ox-card__body oxm-stack">
            {removal?.kind === 'site' ? (
              <div className="ox-alert ox-alert--warn oxm-stack" role="status" data-testid="microsoft-site-removed">
                <strong>{W.site_removed_title(removal.name)}</strong>
                <span>{W.site_removed_sign_in}</span>
                <div className="oxm-row">
                  <button type="button" className="ox-btn ox-btn--primary ox-btn--sm" onClick={() => go(removal.sign_in_url)} data-testid="microsoft-site-remove-sign-in">
                    {W.finish_sign_in}
                  </button>
                  <button type="button" className="ox-btn ox-btn--secondary ox-btn--sm" onClick={() => setRemoval(null)}>
                    {W.done}
                  </button>
                </div>
                <span>{W.site_removed_manual}</span>
                <span data-testid="microsoft-manual-removal">{removal.manual_removal}</span>
              </div>
            ) : null}
            {sites.length === 0 ? (
              <div className="ox-empty" data-testid="microsoft-sites-empty">
                {W.sites_empty}
              </div>
            ) : (
              <ul className="oxm-sites">
                {sites.map((s) => {
                  const st = siteState(s);
                  return (
                    <li key={s.site_id} className="oxm-site" data-testid={`microsoft-site-${s.site_id}`}>
                      <div className="oxm-product__text">
                        <strong>{s.display_name}</strong>
                        <span className="ox-faint ox-ellipsis">{s.site_url}</span>
                      </div>
                      <span className={`ox-pill ${SITE_PILL[st]}`} data-testid={`microsoft-site-state-${s.site_id}`}>
                        {W.site_state[st]}
                      </span>
                      {manage && st === 'waiting' ? (
                        <button type="button" className="ox-btn ox-btn--secondary ox-btn--sm" disabled={busy} onClick={() => doSignInAgain(s)}>
                          {W.finish_sign_in}
                        </button>
                      ) : null}
                      {manage && st !== 'removed' ? (
                        <button
                          type="button"
                          className="ox-btn ox-btn--danger ox-btn--sm"
                          disabled={busy}
                          aria-label={W.remove_site_label(s.display_name)}
                          onClick={() => setConfirm({ kind: 'site', site: s })}
                          data-testid={`microsoft-site-remove-${s.site_id}`}
                        >
                          {W.remove_site}
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
            {manage ? (
              <form
                className="oxm-add"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (siteUrl.trim() !== '') doAddSite();
                }}
              >
                <label className="ox-field" htmlFor="oxm-site-url" style={{ flex: 1 }}>
                  <span className="ox-label">{W.site_url_label}</span>
                  <input
                    id="oxm-site-url"
                    className="ox-input"
                    type="url"
                    value={siteUrl}
                    placeholder={W.site_url_placeholder}
                    onChange={(e) => setSiteUrl(e.target.value)}
                    data-testid="microsoft-site-url"
                  />
                  <span className="ox-hint">{W.add_site_help}</span>
                </label>
                <button type="submit" className="ox-btn ox-btn--primary" disabled={busy || siteUrl.trim() === ''} data-testid="microsoft-site-add">
                  {W.add_site}
                </button>
              </form>
            ) : null}
          </div>
        </section>
      ) : null}

      <OrgModal
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
        title={confirm?.kind === 'site' ? W.remove_site_confirm_title(confirm.site.display_name) : W.disconnect_confirm_title}
        subtitle={confirm?.kind === 'site' ? W.remove_site_confirm_text : W.disconnect_confirm_text}
        testId="microsoft-confirm"
        footer={
          <>
            <button type="button" className="ox-btn ox-btn--secondary" onClick={() => setConfirm(null)}>
              {W.cancel}
            </button>
            <button type="button" className="ox-btn ox-btn--primary" onClick={doConfirm} data-testid="microsoft-confirm-yes">
              {confirm?.kind === 'site' ? W.remove_site_confirm : W.disconnect_confirm}
            </button>
          </>
        }
      >
        {null}
      </OrgModal>
    </div>
  );
}

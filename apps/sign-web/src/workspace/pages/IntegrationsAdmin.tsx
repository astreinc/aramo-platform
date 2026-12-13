import { useCallback, useEffect, useState } from 'react';
import { SIGN_SCOPE_WORDS, scopeLines } from '@aramo/sign-client';
import { useToast } from '@aramo/fe-foundation';

import { errorMessage } from '../api';
import {
  integrationsApi,
  type IntegrationInstallation,
  type IntegrationsOverview,
  type PrivateAppInput,
  type WebhookDelivery,
  type WebhookView,
} from '../integrations-api';
import { Area, Btn, Check, Empty, ErrorBox, Field, Loading, Sel, TextIn, fmtDate } from '../ui';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-10, R-11, R-4 — Settings → Integrations for
// Sign admins (sign:integration:manage): the organization's API applications (register one,
// credentials shown once, revoke), applications Aramo offers (install), and each application's
// webhooks (add, rotate the signing secret, switch off / on, delivery log, redeliver). The server
// enforces every rule; this page only shows and asks.

const PERMISSIONS = Object.keys(SIGN_SCOPE_WORDS);

function SecretOnce({ label, value, onDone }: { label: string; value: string; onDone: () => void }) {
  return (
    <div role="alert" className="sg-card" style={{ padding: 12, background: 'var(--sg-warn-bg, #fff7e6)' }} data-testid="secret-once">
      <strong>{label}</strong>
      <div className="sg-muted">Copy it now. It is shown only once and cannot be shown again.</div>
      <code style={{ display: 'block', wordBreak: 'break-all', margin: '8px 0' }}>{value}</code>
      <Btn size="sm" onClick={onDone}>
        I’ve copied it
      </Btn>
    </div>
  );
}

function RegisterAppForm({ onCreated, onCancel }: { onCreated: (out: { client_id: string; client_secret: string | null }) => void; onCancel: () => void }) {
  const [name, setName] = useState('');
  const [redirects, setRedirects] = useState('');
  const [clientType, setClientType] = useState<'CONFIDENTIAL' | 'PUBLIC'>('CONFIDENTIAL');
  const [userMode, setUserMode] = useState(true);
  const [appMode, setAppMode] = useState(false);
  const [role, setRole] = useState<'sign_sender' | 'sign_viewer' | 'sign_admin'>('sign_sender');
  const [perms, setPerms] = useState<string[]>(['sign:envelope:read']);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const toggle = (p: string) => setPerms((cur) => (cur.includes(p) ? cur.filter((x) => x !== p) : [...cur, p]));
  const submit = async () => {
    setBusy(true);
    setError(null);
    const modes: ('USER' | 'APPLICATION')[] = [...(userMode ? (['USER'] as const) : []), ...(appMode ? (['APPLICATION'] as const) : [])];
    const input: PrivateAppInput = {
      name,
      redirect_uris: redirects.split('\n').map((s) => s.trim()).filter(Boolean),
      client_type: clientType,
      granted_permissions: perms,
      modes,
      ...(appMode ? { integration_role: role } : {}),
    };
    try {
      const out = await integrationsApi.createPrivateApp(input);
      onCreated({ client_id: out.client_id, client_secret: out.client_secret });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="sg-card" style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }} data-testid="register-app-form">
      {error !== null ? <ErrorBox>{error}</ErrorBox> : null}
      <Field label="Application name" htmlFor="app-name">
        <TextIn id="app-name" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="How it connects" htmlFor="app-client-type" help="A web server keeps a secret. A desktop, mobile or command-line app cannot, and uses PKCE instead.">
        <Sel id="app-client-type" value={clientType} onChange={(e) => setClientType(e.target.value as 'CONFIDENTIAL' | 'PUBLIC')}>
          <option value="CONFIDENTIAL">Web server (has a secret)</option>
          <option value="PUBLIC">Desktop, mobile or command line (no secret)</option>
        </Sel>
      </Field>
      <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <Check checked={userMode} onChange={(e) => setUserMode(e.target.checked)} /> People sign in and allow it (acts as each person)
      </label>
      {clientType === 'CONFIDENTIAL' ? (
        <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <Check checked={appMode} onChange={(e) => setAppMode(e.target.checked)} /> Runs on its own (server to server)
        </label>
      ) : null}
      {appMode ? (
        <Field label="Role when it runs on its own" htmlFor="app-role">
          <Sel id="app-role" value={role} onChange={(e) => setRole(e.target.value as typeof role)}>
            <option value="sign_viewer">Sign Viewer</option>
            <option value="sign_sender">Sign Sender</option>
            <option value="sign_admin">Sign Admin</option>
          </Sel>
        </Field>
      ) : null}
      {userMode ? (
        <Field label="Redirect URIs (one per line)" htmlFor="app-redirects" help="https, or http on 127.0.0.1 / localhost for desktop and command-line apps.">
          <Area id="app-redirects" rows={3} value={redirects} onChange={(e) => setRedirects(e.target.value)} />
        </Field>
      ) : null}
      <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
        <legend>What it may do (never more than the person or role allows)</legend>
        {PERMISSIONS.map((p) => (
          <label key={p} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <Check checked={perms.includes(p)} onChange={() => toggle(p)} /> {SIGN_SCOPE_WORDS[p]}
          </label>
        ))}
      </fieldset>
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <Btn disabled={busy} onClick={onCancel}>
          Cancel
        </Btn>
        <Btn variant="primary" disabled={busy || name.trim() === '' || perms.length === 0 || (!userMode && !appMode)} onClick={() => void submit()} data-testid="register-app-submit">
          Register
        </Btn>
      </div>
    </div>
  );
}

function Webhooks({ installation }: { installation: IntegrationInstallation }) {
  const { show: toast } = useToast();
  const [data, setData] = useState<{ items: WebhookView[]; event_types: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState('');
  const [events, setEvents] = useState<string[]>([]);
  const [secret, setSecret] = useState<string | null>(null);
  const [log, setLog] = useState<{ webhook: string; items: WebhookDelivery[] } | null>(null);
  const load = useCallback(() => {
    integrationsApi.webhooks(installation.id).then(setData, (e: unknown) => setError(errorMessage(e)));
  }, [installation.id]);
  useEffect(load, [load]);
  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      load();
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  if (data === null) return error !== null ? <ErrorBox>{error}</ErrorBox> : <Loading />;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }} data-testid="webhooks">
      <strong>Webhooks</strong>
      {error !== null ? <ErrorBox>{error}</ErrorBox> : null}
      {secret !== null ? <SecretOnce label="Signing secret" value={secret} onDone={() => setSecret(null)} /> : null}
      {data.items.length === 0 ? <div className="sg-muted">No webhooks yet.</div> : null}
      {data.items.map((w) => (
        <div key={w.id} style={{ display: 'flex', flexDirection: 'column', gap: 4 }} data-testid="webhook">
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <code>{w.target_url}</code>
            <span className={`sg-tag sg-tag--${w.status === 'ACTIVE' ? 'ok' : 'warn'}`}>{w.status === 'ACTIVE' ? 'On' : w.disabled_reason === 'DELIVERY_FAILURES' ? 'Off — kept failing' : 'Off'}</span>
          </div>
          <div className="sg-muted">{w.event_types.length === 0 ? 'All events' : w.event_types.join(', ')}</div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Btn size="sm" onClick={() => void run(() => integrationsApi.setWebhook(installation.id, w.id, w.status !== 'ACTIVE'))}>
              {w.status === 'ACTIVE' ? 'Switch off' : 'Switch on'}
            </Btn>
            <Btn size="sm" onClick={() => void run(async () => setSecret((await integrationsApi.rotateWebhookSecret(installation.id, w.id)).signing_secret))}>
              New signing secret
            </Btn>
            <Btn size="sm" onClick={() => void run(async () => setLog({ webhook: w.id, items: await integrationsApi.deliveries(installation.id, w.id) }))} data-testid="webhook-log">
              Delivery log
            </Btn>
          </div>
          {log?.webhook === w.id ? (
            log.items.length === 0 ? (
              <div className="sg-muted">No deliveries in the last 30 days.</div>
            ) : (
              <table className="sg-table" data-testid="webhook-deliveries">
                <thead>
                  <tr>
                    <th>Event</th>
                    <th>Status</th>
                    <th>Attempts</th>
                    <th>Last try</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {log.items.map((d) => (
                    <tr key={d.id}>
                      <td>{d.event_type}</td>
                      <td>{d.status === 'DEAD' ? `Failed${d.last_error_code !== null ? ` (${d.last_error_code})` : ''}` : d.status === 'DELIVERED' ? 'Delivered' : 'Pending'}</td>
                      <td>{d.attempt_count}</td>
                      <td>{fmtDate(d.last_attempt_at, true)}</td>
                      <td>
                        {d.status !== 'PENDING' && w.status === 'ACTIVE' ? (
                          <Btn size="sm" onClick={() => void run(async () => {
                            await integrationsApi.redeliver(installation.id, w.id, d.id);
                            toast('Queued to deliver again.');
                          })}>
                            Redeliver
                          </Btn>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )
          ) : null}
        </div>
      ))}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <Field label="Add a webhook (public HTTPS address)" htmlFor={`wh-url-${installation.id}`}>
          <TextIn id={`wh-url-${installation.id}`} value={url} placeholder="https://example.com/aramo-sign" onChange={(e) => setUrl(e.target.value)} />
        </Field>
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
          {data.event_types.map((t) => (
            <label key={t} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <Check checked={events.includes(t)} onChange={() => setEvents((cur) => (cur.includes(t) ? cur.filter((x) => x !== t) : [...cur, t]))} /> {t}
            </label>
          ))}
        </div>
        <div className="sg-muted">No events ticked means all events.</div>
        <Btn
          size="sm"
          style={{ alignSelf: 'flex-start' }}
          disabled={url.trim() === ''}
          onClick={() =>
            void run(async () => {
              const w = await integrationsApi.createWebhook(installation.id, { target_url: url.trim(), event_types: events });
              setSecret(w.signing_secret);
              setUrl('');
              setEvents([]);
            })
          }
          data-testid="webhook-add"
        >
          Add webhook
        </Btn>
      </div>
    </div>
  );
}

export function IntegrationsAdmin() {
  const [data, setData] = useState<IntegrationsOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [registering, setRegistering] = useState(false);
  const [secret, setSecret] = useState<{ label: string; value: string } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const load = useCallback(() => {
    integrationsApi.overview().then(setData, (e: unknown) => setError(errorMessage(e)));
  }, []);
  useEffect(load, [load]);
  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      load();
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  if (data === null) return error !== null ? <ErrorBox>{error}</ErrorBox> : <Loading />;
  const installedKeys = new Set(data.installations.filter((i) => i.status === 'ACTIVE').map((i) => i.application.key));
  const offered = data.applications.filter((a) => a.kind === 'THIRD_PARTY' && a.private !== true && !installedKeys.has(a.key));
  const installs = data.installations.filter((i) => i.status === 'ACTIVE');
  return (
    <section className="sg-card" data-testid="integrations-admin">
      <div className="sg-card__body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div>
            <strong>API applications</strong>
            <div className="sg-muted">Systems that use Aramo Sign for your organization. Developers: see sign.aramo.ai/developers.</div>
          </div>
          {!registering ? (
            <Btn size="sm" style={{ marginLeft: 'auto' }} onClick={() => setRegistering(true)} data-testid="register-app">
              Register an application
            </Btn>
          ) : null}
        </div>
        {error !== null ? <ErrorBox>{error}</ErrorBox> : null}
        {secret !== null ? <SecretOnce label={secret.label} value={secret.value} onDone={() => setSecret(null)} /> : null}
        {registering ? (
          <RegisterAppForm
            onCancel={() => setRegistering(false)}
            onCreated={(out) => {
              setRegistering(false);
              setSecret({ label: 'Client credentials', value: out.client_secret === null ? `client_id ${out.client_id} (no secret: use PKCE)` : `client_id ${out.client_id}\nclient_secret ${out.client_secret}` });
              load();
            }}
          />
        ) : null}
        {installs.length === 0 ? <Empty title="No applications yet." /> : null}
        {installs.map((i) => (
          <div key={i.id} style={{ borderTop: '1px solid var(--sg-line, #e5e7eb)', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }} data-testid="integration-installation">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <strong>{i.application.name}</strong>
              <span className="sg-tag sg-tag--ok">{i.application.kind === 'FIRST_PARTY' ? 'Aramo' : i.application.private === true ? 'Your organization' : 'Installed'}</span>
              <span style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
                <Btn size="sm" onClick={() => setOpen(open === i.id ? null : i.id)}>
                  {open === i.id ? 'Close' : 'Manage'}
                </Btn>
              </span>
            </div>
            <div className="sg-muted">{scopeLines(i.granted_permissions).join(' · ')}</div>
            {open === i.id ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {i.credentials.map((c) => (
                  <div key={c.id} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <code>{c.client_id}</code>
                    <span className="sg-muted">{c.client_type === 'PUBLIC' ? 'No secret (PKCE)' : 'Has a secret'} · last used {c.last_used_at === null ? 'never' : fmtDate(c.last_used_at)}</span>
                    {i.application.kind === 'THIRD_PARTY' ? (
                      <Btn size="sm" variant="danger" onClick={() => void run(() => integrationsApi.revokeCredential(i.id, c.id))}>
                        Revoke
                      </Btn>
                    ) : null}
                  </div>
                ))}
                {i.application.kind === 'THIRD_PARTY' ? (
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <Btn size="sm" onClick={() => void run(async () => {
                      const c = await integrationsApi.newCredential(i.id);
                      setSecret({ label: 'New client secret', value: `client_id ${c.client_id}\nclient_secret ${c.client_secret}` });
                    })}>
                      New client secret
                    </Btn>
                    <Btn size="sm" variant="danger" onClick={() => void run(() => integrationsApi.revoke(i.id))} data-testid="integration-remove">
                      Remove application
                    </Btn>
                  </div>
                ) : null}
                <Webhooks installation={i} />
              </div>
            ) : null}
          </div>
        ))}
        {offered.length > 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <strong>Applications you can add</strong>
            {offered.map((a) => (
              <div key={a.key} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }} data-testid="offered-app">
                <span>{a.name}</span>
                {a.publisher != null ? <span className="sg-muted">{a.publisher}</span> : null}
                <Btn
                  size="sm"
                  style={{ marginLeft: 'auto' }}
                  disabled={!a.modes.includes('USER')}
                  onClick={() => void run(() => integrationsApi.install({ application_key: a.key, granted_permissions: a.requested_permissions, modes: ['USER'] }))}
                >
                  Add
                </Btn>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </section>
  );
}

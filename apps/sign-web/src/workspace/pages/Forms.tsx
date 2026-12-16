import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, Route, Routes, useNavigate, useParams, useSearchParams } from 'react-router-dom';

import {
  FORM_STATUS_LABEL,
  PAUSE_REASON_TEXT,
  formsApi,
  formsErrorMessage,
  type FormPreset,
  type FormResponseRow,
  type FormTemplateChoice,
  type SignForm,
} from '../forms-api';
import { Btn, Empty, ErrorBox, Field, Loading, Sel, StatusPill, TextIn, fmtDate } from '../ui';
import { useWorkspace } from '../workspace';

// Aramo-Sign-Forms-1-Directive-v1_0-LOCKED R-8 — Forms: a template published as a public link.
// Anyone with the link gives their name and email, proves the email with a code, and signs as the
// template's first signing role; the other roles are fixed here by the publisher. The server
// decides availability (features.forms), eligibility and every rule; these pages only display.

export const FORM_LIMITS = { maxResponsesDefault: 100, maxResponsesCap: 10_000, duplicateDefault: 7, duplicateMax: 90 } as const;

export function FormsPage() {
  const { ctx } = useWorkspace();
  if (ctx.features?.forms !== true) {
    return (
      <div className="sg-page">
        <Empty title="Forms aren’t available">Forms are part of the paid Aramo Sign plans.</Empty>
      </div>
    );
  }
  return (
    <Routes>
      <Route index element={<FormsList />} />
      <Route path="new" element={<FormCreate />} />
      <Route path=":id" element={<FormDetail />} />
    </Routes>
  );
}

function copyLink(url: string, toast: (m: string) => void): void {
  void navigator.clipboard?.writeText(url).then(
    () => toast('Link copied'),
    () => toast('Could not copy the link'),
  );
}

const STATUS_TAG: Record<SignForm['status'], string> = { ACTIVE: 'ok', PAUSED: 'warn', EXPIRED: 'grey', LIMIT_REACHED: 'grey', CLOSED: 'grey' };

function FormStatus({ form }: { form: SignForm }) {
  return (
    <span className={`sg-tag sg-tag--${STATUS_TAG[form.status]}`} data-testid={`form-status-${form.id}`} title={form.pause_reason !== null ? PAUSE_REASON_TEXT[form.pause_reason] : undefined}>
      {FORM_STATUS_LABEL[form.status]}
    </span>
  );
}

function FormsList() {
  const { base, toast } = useWorkspace();
  const [items, setItems] = useState<SignForm[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    formsApi
      .list()
      .then((r) => setItems(r.items))
      .catch((e: unknown) => setError(formsErrorMessage(e)));
  }, []);

  return (
    <div className="sg-page sg-page--wide" data-testid="forms-page">
      <div className="sg-pagehead">
        <h1 className="sg-h1">Forms</h1>
        <div className="sg-pagehead__end">
          <Link className="sg-btn sg-btn--primary" to={`${base}/forms/new`} data-testid="form-new">
            New form
          </Link>
        </div>
      </div>
      <p className="sg-muted" style={{ marginTop: 0 }}>
        Publish a template as a link. Anyone with the link enters their name and email, confirms the email with a code and signs. Each response is one envelope.
      </p>
      {error !== '' ? <ErrorBox>{error}</ErrorBox> : null}
      {items === null && error === '' ? <Loading /> : null}
      {items !== null && items.length === 0 ? (
        <section className="sg-card">
          <Empty title="No forms yet">Create a form from one of your templates.</Empty>
        </section>
      ) : null}
      {items !== null && items.length > 0 ? (
        <section className="sg-card">
          <table className="sg-table" data-testid="forms-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Template</th>
                <th>Status</th>
                <th>Responses</th>
                <th>Expires</th>
                <th aria-label="Link" />
              </tr>
            </thead>
            <tbody>
              {items.map((f) => (
                <tr key={f.id} data-testid={`form-row-${f.id}`}>
                  <td>
                    <Link to={`${base}/forms/${f.id}`}>{f.name}</Link>
                  </td>
                  <td>{f.template_name ?? '—'}</td>
                  <td>
                    <FormStatus form={f} />
                  </td>
                  <td data-testid={`form-count-${f.id}`}>
                    {f.responses_used} of {f.max_responses}
                  </td>
                  <td>{f.valid_until === null ? 'Never' : fmtDate(f.valid_until)}</td>
                  <td>
                    {f.link_url !== null ? (
                      <Btn size="sm" onClick={() => copyLink(f.link_url as string, toast)} data-testid={`form-copy-${f.id}`}>
                        Copy link
                      </Btn>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}
    </div>
  );
}

function blankPreset(role_key: string): FormPreset {
  return { role_key, name: '', email: '' };
}

/** A local date (YYYY-MM-DD) → the end of that day, local time, as an ISO instant; '' → null. */
export function endOfLocalDay(date: string): string | null {
  if (date === '') return null;
  const [y, m, d] = date.split('-').map(Number);
  if (y === undefined || m === undefined || d === undefined) return null;
  return new Date(y, m - 1, d, 23, 59, 59).toISOString();
}

function FormCreate() {
  const { base } = useWorkspace();
  const nav = useNavigate();
  const [params] = useSearchParams();
  const [choices, setChoices] = useState<FormTemplateChoice[] | null>(null);
  const [error, setError] = useState('');
  const [templateId, setTemplateId] = useState(params.get('template') ?? '');
  const [name, setName] = useState('');
  const [presets, setPresets] = useState<Record<string, FormPreset>>({});
  const [values, setValues] = useState<Record<string, string>>({});
  const [routing, setRouting] = useState<'SEQUENTIAL' | 'PARALLEL'>('SEQUENTIAL');
  const [maxResponses, setMaxResponses] = useState(String(FORM_LIMITS.maxResponsesDefault));
  const [validUntil, setValidUntil] = useState('');
  const [dupDays, setDupDays] = useState(String(FORM_LIMITS.duplicateDefault));
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    formsApi
      .templates()
      .then((r) => setChoices(r.items))
      .catch((e: unknown) => setError(formsErrorMessage(e)));
  }, []);

  const chosen = useMemo(() => choices?.find((c) => c.template_id === templateId) ?? null, [choices, templateId]);
  const otherSigners = useMemo(() => (chosen?.roles ?? []).filter((r) => r.kind === 'SIGNER' && r.role_key !== chosen?.respondent_role_key).sort((a, b) => a.order - b.order), [chosen]);
  const ccRoles = useMemo(() => (chosen?.roles ?? []).filter((r) => r.kind === 'CC').sort((a, b) => a.order - b.order), [chosen]);
  const respondentLabel = chosen?.roles.find((r) => r.role_key === chosen.respondent_role_key)?.label ?? null;

  useEffect(() => {
    if (chosen !== null && name === '') setName(chosen.name);
    // Only when the template changes: the person may clear the name on purpose.
  }, [chosen?.template_id]);

  const preset = (role_key: string): FormPreset => presets[role_key] ?? blankPreset(role_key);
  const setPreset = (role_key: string, patch: Partial<FormPreset>) => setPresets((p) => ({ ...p, [role_key]: { ...preset(role_key), ...patch } }));

  const max = Number(maxResponses);
  const dup = Number(dupDays);
  const numbersOk = Number.isInteger(max) && max >= 1 && max <= FORM_LIMITS.maxResponsesCap && Number.isInteger(dup) && dup >= 0 && dup <= FORM_LIMITS.duplicateMax;
  const signersOk = otherSigners.every((r) => preset(r.role_key).name.trim() !== '' && preset(r.role_key).email.trim() !== '');
  const valuesOk = (chosen?.sender_variables ?? []).every((v) => (values[v.key] ?? '').trim() !== '');
  const ready = chosen !== null && chosen.eligible && name.trim() !== '' && numbersOk && signersOk && valuesOk;

  const submit = async () => {
    if (!ready || chosen === null) return;
    setBusy(true);
    setError('');
    try {
      const cc = ccRoles.map((r) => preset(r.role_key)).filter((p) => p.email.trim() !== '');
      const f = await formsApi.create({
        name: name.trim(),
        template_id: chosen.template_id,
        recipients: otherSigners.map((r) => ({ role_key: r.role_key, name: preset(r.role_key).name.trim(), email: preset(r.role_key).email.trim() })),
        cc: cc.map((p) => ({ role_key: p.role_key, name: p.name.trim() === '' ? p.email.trim() : p.name.trim(), email: p.email.trim() })),
        values: Object.fromEntries((chosen.sender_variables ?? []).map((v) => [v.key, (values[v.key] ?? '').trim()])),
        routing_mode: routing,
        max_responses: max,
        valid_until: endOfLocalDay(validUntil),
        duplicate_window_days: dup,
      });
      nav(`${base}/forms/${f.id}`);
    } catch (e) {
      setError(formsErrorMessage(e));
      setBusy(false);
    }
  };

  if (choices === null) return error !== '' ? <ErrorBox>{error}</ErrorBox> : <Loading />;

  return (
    <div className="sg-page" data-testid="form-create">
      <Link className="sg-back" to={`${base}/forms`}>
        ← Forms
      </Link>
      <h1 className="sg-h1">New form</h1>
      {error !== '' ? <ErrorBox>{error}</ErrorBox> : null}
      <section className="sg-card">
        <div className="sg-card__body">
          <Field label="Template" htmlFor="form-template">
            <Sel id="form-template" value={templateId} onChange={(e) => setTemplateId(e.target.value)} data-testid="form-template">
              <option value="">Choose a template</option>
              {choices.map((c) => (
                <option key={c.template_id} value={c.template_id} disabled={!c.eligible}>
                  {c.eligible ? c.name : `${c.name} — ${c.reason_text ?? 'cannot become a form'}`}
                </option>
              ))}
            </Sel>
          </Field>
          {chosen !== null && !chosen.eligible ? (
            <p className="sg-help" role="alert" data-testid="form-template-reason">
              {chosen.reason_text}
            </p>
          ) : null}
          {chosen !== null && chosen.eligible ? (
            <>
              <Field label="Form name" htmlFor="form-name" help="People see this name on the form page.">
                <TextIn id="form-name" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} data-testid="form-name" />
              </Field>
              <p className="sg-help" data-testid="form-respondent">
                The person who opens the link signs as <strong>{respondentLabel}</strong>.
              </p>
              {otherSigners.map((r) => (
                <fieldset key={r.role_key} className="sg-fieldset" data-testid={`form-preset-${r.role_key}`}>
                  <legend>{r.label} (signs after the person who opens the link)</legend>
                  <Field label="Name" htmlFor={`p-${r.role_key}-name`}>
                    <TextIn id={`p-${r.role_key}-name`} value={preset(r.role_key).name} onChange={(e) => setPreset(r.role_key, { name: e.target.value })} />
                  </Field>
                  <Field label="Email" htmlFor={`p-${r.role_key}-email`}>
                    <TextIn id={`p-${r.role_key}-email`} type="email" value={preset(r.role_key).email} onChange={(e) => setPreset(r.role_key, { email: e.target.value })} />
                  </Field>
                </fieldset>
              ))}
              {ccRoles.map((r) => (
                <fieldset key={r.role_key} className="sg-fieldset" data-testid={`form-cc-${r.role_key}`}>
                  <legend>{r.label} (gets a copy; optional)</legend>
                  <Field label="Name" htmlFor={`c-${r.role_key}-name`}>
                    <TextIn id={`c-${r.role_key}-name`} value={preset(r.role_key).name} onChange={(e) => setPreset(r.role_key, { name: e.target.value })} />
                  </Field>
                  <Field label="Email" htmlFor={`c-${r.role_key}-email`}>
                    <TextIn id={`c-${r.role_key}-email`} type="email" value={preset(r.role_key).email} onChange={(e) => setPreset(r.role_key, { email: e.target.value })} />
                  </Field>
                </fieldset>
              ))}
              {chosen.sender_variables.map((v) => (
                <Field key={v.key} label={v.label} htmlFor={`v-${v.key}`} help="The same on every response.">
                  <TextIn id={`v-${v.key}`} value={values[v.key] ?? ''} onChange={(e) => setValues((x) => ({ ...x, [v.key]: e.target.value }))} data-testid={`form-value-${v.key}`} />
                </Field>
              ))}
              {otherSigners.length > 0 ? (
                <Field label="Signing order" htmlFor="form-routing">
                  <Sel id="form-routing" value={routing} onChange={(e) => setRouting(e.target.value === 'PARALLEL' ? 'PARALLEL' : 'SEQUENTIAL')}>
                    <option value="SEQUENTIAL">One after another</option>
                    <option value="PARALLEL">All at the same time</option>
                  </Sel>
                </Field>
              ) : null}
              <SettingsFields maxResponses={maxResponses} setMaxResponses={setMaxResponses} validUntil={validUntil} setValidUntil={setValidUntil} dupDays={dupDays} setDupDays={setDupDays} />
            </>
          ) : null}
        </div>
      </section>
      <div className="sg-actions">
        <Btn onClick={() => nav(`${base}/forms`)}>Cancel</Btn>
        <Btn variant="primary" disabled={!ready || busy} onClick={() => void submit()} data-testid="form-publish">
          {busy ? 'Publishing…' : 'Publish form'}
        </Btn>
      </div>
    </div>
  );
}

function SettingsFields(p: {
  maxResponses: string;
  setMaxResponses: (v: string) => void;
  validUntil: string;
  setValidUntil: (v: string) => void;
  dupDays: string;
  setDupDays: (v: string) => void;
}) {
  return (
    <>
      <Field label="Most responses" htmlFor="form-max" help={`Each response is one envelope. Up to ${FORM_LIMITS.maxResponsesCap.toLocaleString()}.`}>
        <TextIn id="form-max" inputMode="numeric" value={p.maxResponses} onChange={(e) => p.setMaxResponses(e.target.value.replace(/\D/g, ''))} data-testid="form-max" />
      </Field>
      <Field label="Stop taking responses after" htmlFor="form-until" help="Leave empty to keep the form open.">
        <TextIn id="form-until" type="date" value={p.validUntil} onChange={(e) => p.setValidUntil(e.target.value)} data-testid="form-until" />
      </Field>
      <Field label="Days before the same email can respond again" htmlFor="form-dup" help={`0 to ${FORM_LIMITS.duplicateMax}. 0 lets the same email respond any time.`}>
        <TextIn id="form-dup" inputMode="numeric" value={p.dupDays} onChange={(e) => p.setDupDays(e.target.value.replace(/\D/g, ''))} data-testid="form-dup" />
      </Field>
    </>
  );
}

function localDateOf(iso: string | null): string {
  if (iso === null) return '';
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const RESPONSE_LABEL: Record<FormResponseRow['state'], string> = {
  VERIFYING: 'Checking email',
  SIGNING: 'Signing',
  DONE: 'Finished',
  ABANDONED: 'Not finished',
};

function FormDetail() {
  const { id = '' } = useParams();
  const { base, toast } = useWorkspace();
  const [data, setData] = useState<{ form: SignForm; responses: FormResponseRow[] } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [settings, setSettings] = useState<{ name: string; max: string; until: string; dup: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await formsApi.get(id));
      setError('');
    } catch (e) {
      setError(formsErrorMessage(e));
    }
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);

  const run = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    setError('');
    try {
      await fn();
      toast(done);
      await load();
      return true;
    } catch (e) {
      setError(formsErrorMessage(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (data === null) return error !== '' ? <ErrorBox>{error}</ErrorBox> : <Loading />;
  const { form, responses } = data;
  const closed = form.status === 'CLOSED';
  const paused = form.status === 'PAUSED';

  const saveSettings = async () => {
    if (settings === null) return;
    const ok = await run(
      () =>
        formsApi.update(form.id, {
          name: settings.name.trim(),
          max_responses: Number(settings.max),
          duplicate_window_days: Number(settings.dup),
          valid_until: endOfLocalDay(settings.until),
        }),
      'Form updated',
    );
    if (ok) setSettings(null);
  };

  return (
    <div className="sg-page sg-page--wide" data-testid="form-detail">
      <Link className="sg-back" to={`${base}/forms`}>
        ← Forms
      </Link>
      <div className="sg-pagehead">
        <h1 className="sg-h1">{form.name}</h1>
        <div className="sg-pagehead__end">
          <FormStatus form={form} />
        </div>
      </div>
      {error !== '' ? <ErrorBox>{error}</ErrorBox> : null}
      {form.pause_reason !== null && paused ? (
        <p className="sg-help" role="status" data-testid="form-pause-reason">
          {PAUSE_REASON_TEXT[form.pause_reason]}
        </p>
      ) : null}

      <section className="sg-card">
        <div className="sg-card__head">Link</div>
        <div className="sg-card__body">
          {form.link_url !== null ? (
            <>
              <code data-testid="form-link" style={{ wordBreak: 'break-all' }}>
                {form.link_url}
              </code>
              <div className="sg-actions">
                <Btn size="sm" onClick={() => copyLink(form.link_url as string, toast)} data-testid="form-copy">
                  Copy link
                </Btn>
                <Btn
                  size="sm"
                  disabled={busy}
                  title="The old link stops working."
                  onClick={() => {
                    if (window.confirm('Make a new link? The old link stops working.')) void run(() => formsApi.newLink(form.id), 'New link made');
                  }}
                  data-testid="form-new-link"
                >
                  New link
                </Btn>
              </div>
            </>
          ) : (
            <p className="sg-help">{closed ? 'This form is closed. Its link no longer works.' : 'The link is not available right now.'}</p>
          )}
        </div>
      </section>

      {!closed ? (
        <div className="sg-actions" data-testid="form-actions">
          {form.status === 'ACTIVE' || form.status === 'EXPIRED' || form.status === 'LIMIT_REACHED' ? (
            <Btn disabled={busy} onClick={() => void run(() => formsApi.pause(form.id), 'Form paused')} data-testid="form-pause">
              Pause
            </Btn>
          ) : null}
          {paused ? (
            <Btn variant="primary" disabled={busy || form.newer_template_version} title={form.newer_template_version ? 'Update the form to the new template version first.' : undefined} onClick={() => void run(() => formsApi.resume(form.id), 'Form resumed')} data-testid="form-resume">
              Resume
            </Btn>
          ) : null}
          {form.newer_template_version ? (
            <Btn disabled={busy} onClick={() => void run(() => formsApi.updateVersion(form.id), 'Form updated to the new template version')} data-testid="form-update-version">
              Use the new template version
            </Btn>
          ) : null}
          <Btn
            variant="danger"
            disabled={busy}
            onClick={() => {
              if (window.confirm('Close this form? Its link stops working for good. Envelopes already started are not affected.')) void run(() => formsApi.close(form.id), 'Form closed');
            }}
            data-testid="form-close"
          >
            Close form
          </Btn>
        </div>
      ) : null}

      <section className="sg-card">
        <div className="sg-card__head">Settings</div>
        <div className="sg-card__body">
          {settings === null ? (
            <>
              <dl className="sg-dl" data-testid="form-settings">
                <dt>Template</dt>
                <dd>
                  {form.template_name ?? '—'}
                  {form.newer_template_version ? <span className="sg-tag sg-tag--warn" style={{ marginLeft: 8 }}>New version available</span> : null}
                </dd>
                <dt>Responses</dt>
                <dd>
                  {form.responses_used} of {form.max_responses}
                </dd>
                <dt>Stops taking responses</dt>
                <dd>{form.valid_until === null ? 'Never' : fmtDate(form.valid_until, true)}</dd>
                <dt>Same email again after</dt>
                <dd>{form.duplicate_window_days === 0 ? 'Any time' : `${form.duplicate_window_days} days`}</dd>
                <dt>Other people</dt>
                <dd>
                  {[...form.recipients, ...form.cc].length === 0
                    ? 'None'
                    : [...form.recipients.map((p) => `${p.name} <${p.email}> (signs)`), ...form.cc.map((p) => `${p.name} <${p.email}> (copy)`)].join(', ')}
                </dd>
              </dl>
              {!closed ? (
                <Btn
                  size="sm"
                  onClick={() => setSettings({ name: form.name, max: String(form.max_responses), until: localDateOf(form.valid_until), dup: String(form.duplicate_window_days) })}
                  data-testid="form-edit"
                >
                  Edit settings
                </Btn>
              ) : null}
              <p className="sg-help">To change the people or values, close this form and publish a new one.</p>
            </>
          ) : (
            <>
              <Field label="Form name" htmlFor="form-edit-name">
                <TextIn id="form-edit-name" value={settings.name} maxLength={200} onChange={(e) => setSettings({ ...settings, name: e.target.value })} />
              </Field>
              <SettingsFields
                maxResponses={settings.max}
                setMaxResponses={(v) => setSettings({ ...settings, max: v })}
                validUntil={settings.until}
                setValidUntil={(v) => setSettings({ ...settings, until: v })}
                dupDays={settings.dup}
                setDupDays={(v) => setSettings({ ...settings, dup: v })}
              />
              <div className="sg-actions">
                <Btn onClick={() => setSettings(null)}>Cancel</Btn>
                <Btn variant="primary" disabled={busy || settings.name.trim() === '' || settings.max === '' || settings.dup === ''} onClick={() => void saveSettings()} data-testid="form-save">
                  Save
                </Btn>
              </div>
            </>
          )}
        </div>
      </section>

      <section className="sg-card">
        <div className="sg-card__head">Responses</div>
        <div className="sg-card__body">
          {responses.length === 0 ? (
            <p className="sg-help">No responses yet.</p>
          ) : (
            <table className="sg-table" data-testid="form-responses">
              <thead>
                <tr>
                  <th>Started</th>
                  <th>Response</th>
                  <th>Envelope</th>
                </tr>
              </thead>
              <tbody>
                {responses.map((r) => (
                  <tr key={r.id}>
                    <td>{fmtDate(r.created_at, true)}</td>
                    <td>{RESPONSE_LABEL[r.state]}</td>
                    <td>{r.envelope_id !== null ? <Link to={`${base}/envelopes/${r.envelope_id}`}>{r.envelope_status !== null ? <StatusPill status={r.envelope_status} /> : 'Open'}</Link> : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </div>
  );
}

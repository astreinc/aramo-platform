import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { Link, Route, Routes, useNavigate, useParams } from 'react-router-dom';
import { ENVELOPE_MESSAGE_MAX, ENVELOPE_SUBJECT_MAX, FIXED_FORM_PREVIEW_NOTE, templateAccess, type TemplateAccess } from '@aramo/sign-client';
import { contentPreviewIframeDoc } from '@aramo/template-content';
import { TEMPLATE_SYNC_COPY } from '@aramo/document-templates-web/sync';

import { PdfDocument } from '../../guest/pdf-view';
import { errorMessage, senderApi, type RoutingMode, type SenderTemplate, type TemplatePreview, type TemplateRole } from '../api';
import { Area, Btn, Empty, ErrorBox, Field, Loading, Sel, TextIn, fmtDate } from '../ui';
import { useWorkspace } from '../workspace';

// DOC-TEMPLATE-LIB-1 T-5 — Implementation Directive v1.0 (LOCKED) §7.3–7.4 (ADR-0034 D6,
// D7, D11, D12). Templates are Documents-owned and managed in Org Home; Aramo Sign keeps
// only the "use" side: list the organization's templates (Amendment M-A6 §3.1: every
// template the organization may use; the user chooses), preview them with the
// organization's branding, and start an envelope from one. M-A6 §3.5 — a template with
// signing roles asks for one person per signing role (and optional copy recipients). Variables the organization profile does not
// supply become fields the sender fills in. Every authority stays server-side (plan
// capability, document_template:read, sign:envelope:create); this page only reflects it.
//
// Aramo Sign Feature-Parity 1.1 (Feature-Parity Program Directive v1.0 LOCKED §1.1; PO locked
// model 2026-11-01) — templates are created only as Aramo (platform) defaults; the organization
// adopts one, edits and approves it in Org Home (the shared Template Studio). Aramo Sign never
// creates or edits a template: it links to Org Home for that. While `sign.templates` is not
// available (R-8) the page shows "Coming soon" and is never presented as part of a plan; the
// Free plan never gets templates (Catalog v2 P-6, refused by the server).

// TEMPLATE-PRODUCT-1 §8.1–8.2 — a PERSONAL account gets its own templates and the shared Studio
// (loaded as its own chunk); the "Use template" page below is shared with it.
const PersonalTemplatesPage = lazy(() => import('./PersonalTemplates').then((m) => ({ default: m.PersonalTemplatesPage })));

export function TemplatesPage() {
  const { ctx } = useWorkspace();
  if (ctx.workspace === 'personal') {
    return (
      <Routes>
        <Route path=":id/use" element={<UseTemplate />} />
        <Route
          path="*"
          element={
            <Suspense fallback={<Loading />}>
              <PersonalTemplatesPage />
            </Suspense>
          }
        />
      </Routes>
    );
  }
  return (
    <Routes>
      <Route index element={<TemplateList />} />
      <Route path=":id/use" element={<UseTemplate />} />
      <Route path="*" element={<TemplateList />} />
    </Routes>
  );
}

// The Org Home template administration (where templates are created and approved).
function orgTemplatesUrl(appHomeUrl: string | null): string | null {
  return appHomeUrl === null ? null : `${appHomeUrl.replace(/\/+$/, '')}/org/document-templates`;
}

function Unavailable({ title, tag = 'Not available', children }: { title: string; tag?: string; children: React.ReactNode }) {
  return (
    <div className="sg-page sg-page--wide">
      <div className="sg-pagehead">
        <h1 className="sg-h1">Templates</h1>
        <span className="sg-tag sg-tag--grey" data-testid="templates-unavailable-tag">
          {tag}
        </span>
      </div>
      <section className="sg-card" data-testid="templates-unavailable">
        <div className="sg-empty" style={{ padding: '48px 20px' }}>
          <div className="sg-empty__t">{title}</div>
          {children}
        </div>
      </section>
    </div>
  );
}

// The plan / permission state every template screen shares. Client Rule Consolidation C3
// (audit row 14) — the one templates-access rule (@aramo/sign-client), plan check included.
function useTemplateAccess(): TemplateAccess {
  const { ctx } = useWorkspace();
  return templateAccess(ctx, 'use');
}

function AccessGate({ access }: { access: Exclude<TemplateAccess, 'ok'> }) {
  if (access === 'upgrade')
    return (
      <Unavailable title="Templates aren’t included in your plan">
        Templates come with every paid Aramo Sign plan. An admin can change the plan in your plan settings.
      </Unavailable>
    );
  return access === 'unavailable' ? (
    <Unavailable title="Templates are coming soon" tag="Coming soon">
      Starting envelopes from your organization’s templates is coming soon. It isn’t part of any plan yet. Until then, create each envelope from your PDF.
    </Unavailable>
  ) : (
    <Unavailable title="You don’t have access to templates">
      Ask your organization admin for access to document templates.
    </Unavailable>
  );
}

function TemplateList() {
  const { base, ctx } = useWorkspace();
  const access = useTemplateAccess();
  const [items, setItems] = useState<SenderTemplate[] | null>(null);
  const [unavailableTypes, setUnavailableTypes] = useState<number>(0);
  const [error, setError] = useState('');
  const [previewing, setPreviewing] = useState<string | null>(null);

  useEffect(() => {
    if (access !== 'ok') return;
    senderApi
      .templates()
      .then((r) => {
        setItems(r.items);
        setUnavailableTypes(r.unavailable.length);
      })
      .catch((e: unknown) => setError(errorMessage(e)));
  }, [access]);

  if (access !== 'ok') return <AccessGate access={access} />;
  const manageUrl = orgTemplatesUrl(ctx.app_home_url);

  return (
    <div className="sg-page sg-page--wide">
      <div className="sg-pagehead">
        <h1 className="sg-h1">Templates</h1>
        <div className="sg-pagehead__end">
          {manageUrl !== null ? (
            <a className="sg-btn" href={manageUrl} data-testid="manage-templates-link">
              Adopt and edit templates in Org Home
            </a>
          ) : null}
        </div>
      </div>
      <p className="sg-muted" style={{ marginTop: 0 }}>
        Your organization’s document templates, with your organization’s branding. Choose the one you need. To add one, adopt an Aramo template in Org Home, edit it and approve it.
      </p>
      {error !== '' ? <ErrorBox>{error}</ErrorBox> : null}
      {items === null && error === '' ? <Loading /> : null}
      {items !== null && items.length === 0 ? (
        <section className="sg-card">
          <Empty title="No templates yet">
            {unavailableTypes > 0
              ? 'Your organization needs to choose a template for its document types. An admin can do this in Org Home.'
              : 'Your organization has no document templates to start an envelope from yet.'}
          </Empty>
        </section>
      ) : null}
      {items !== null && items.length > 0 ? (
        <section className="sg-card">
          {items.map((t) => (
            <div key={t.template_id} data-testid={`template-${t.template_id}`}>
              <div className="sg-row">
                <span className="sg-docicon" aria-hidden="true" />
                <div className="sg-row__main">
                  <div className="sg-row__t">{t.name}</div>
                  <div className="sg-row__s">
                    {t.category ?? t.document_type.name} · {t.owner_scope === 'PLATFORM' ? 'Aramo default' : 'Your organization'} · v{t.version_number} · Updated{' '}
                    {fmtDate(t.updated_at)}
                  </div>
                  <div className="sg-row__s" data-testid={`template-meta-${t.template_id}`}>
                    {templateMeta(t)}
                    {t.is_default === true ? (
                      <>
                        {' '}
                        <span className="sg-tag sg-tag--grey">Default for {t.document_type.name}</span>
                      </>
                    ) : null}
                  </div>
                  {t.description !== null && t.description.trim() !== '' ? <div className="sg-row__s sg-faint">{t.description}</div> : null}
                  {/* TEMPLATE-SYNC-1 S-11 — a badge only: the organization updates it in Org Home. */}
                  {t.master?.newer_available === true ? (
                    <span className="sg-tag sg-tag--warn" data-testid={`template-master-${t.template_id}`}>
                      {TEMPLATE_SYNC_COPY.badgeNewerUseOnly}
                    </span>
                  ) : null}
                </div>
                <Btn size="sm" onClick={() => setPreviewing(previewing === t.template_id ? null : t.template_id)} aria-expanded={previewing === t.template_id}>
                  {previewing === t.template_id ? 'Hide preview' : 'Preview'}
                </Btn>
                {ctx.can_send ? (
                  <Link className="sg-btn sg-btn--sm sg-btn--primary" to={`${base}/templates/${t.template_id}/use`} data-testid={`use-template-${t.template_id}`}>
                    Use template
                  </Link>
                ) : null}
                {/* FORMS-1 R-8 — publish this template as a form (the create page shows whether it can be). */}
                {ctx.features?.forms === true ? (
                  <Link className="sg-btn sg-btn--sm" to={`${base}/forms/new?template=${encodeURIComponent(t.template_id)}`} data-testid={`create-form-${t.template_id}`}>
                    Create form
                  </Link>
                ) : null}
              </div>
              {previewing === t.template_id ? <PreviewPanel template={t} values={{}} /> : null}
            </div>
          ))}
        </section>
      ) : null}
    </div>
  );
}

// The template rendered with the organization's branding and the sender's values so far.
// html content is the server's allowlisted html, shown in a fully sandboxed frame; an Aramo
// fixed form is its official PDF, shown read-only (FIXED-PREVIEW-1 FP-3).
export function PreviewPanel({ template, values }: { template: SenderTemplate; values: Record<string, string> }) {
  const [preview, setPreview] = useState<TemplatePreview | null>(null);
  const [error, setError] = useState('');
  const key = JSON.stringify(values);
  useEffect(() => {
    let live = true;
    senderApi
      .previewTemplate(template.template_id, JSON.parse(key) as Record<string, string>)
      .then((p) => live && setPreview(p))
      .catch((e: unknown) => live && setError(errorMessage(e)));
    return () => {
      live = false;
    };
  }, [template.template_id, key]);
  if (error !== '') return <ErrorBox>{error}</ErrorBox>;
  if (preview === null) return <Loading label="Preparing preview…" />;
  return (
    <div className="sg-card__body" data-testid="template-preview">
      {preview.letterhead.organization_name !== null ? <div className="sg-muted">{preview.letterhead.organization_name}</div> : null}
      <h2 style={{ margin: '6px 0' }}>
        {preview.title}
      </h2>
      {typeof preview.pdf_base64 === 'string' && preview.pdf_base64 !== '' ? (
        // TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 3 — the guest PdfDocument inside a scoped
        // wrapper with its own page / canvas rules (styles.css .sg-tplpreview): the canvas keeps
        // to the row's width instead of its device-pixel size.
        <div className="sg-tplpreview" data-testid="template-preview-pdf">
          <PdfDocument
            base64={preview.pdf_base64}
            fields={[]}
            display={() => null}
            activeField={null}
            label={() => ''}
            actionLabel={() => ''}
            onField={() => undefined}
            onError={() => setError('The form could not be shown. Try again.')}
          />
          <div className="sg-row__s sg-faint" style={{ marginTop: 8 }}>
            {FIXED_FORM_PREVIEW_NOTE}
          </div>
        </div>
      ) : preview.html !== null ? (
        <iframe title={`Preview of ${template.name}`} sandbox="" srcDoc={contentPreviewIframeDoc(preview.html)} style={{ width: '100%', minHeight: 320, border: '1px solid var(--line)' }} />
      ) : (
        preview.blocks.map((b, i) =>
          b.type === 'HEADING' ? (
            <h3 key={i}>
              {b.text}
            </h3>
          ) : (
            <p key={i} style={{ whiteSpace: 'pre-wrap' }}>
              {b.text}
            </p>
          ),
        )
      )}
    </div>
  );
}

// M-A6 §3.7 — "2 signers · 1 copy · signs in order".
function templateMeta(t: SenderTemplate): string {
  const signers = t.signer_role_count ?? 1;
  const copies = t.cc_role_count ?? 0;
  const parts = [`${signers} ${signers === 1 ? 'signer' : 'signers'}`];
  if (copies > 0) parts.push(`${copies} ${copies === 1 ? 'copy' : 'copies'}`);
  if (signers > 1) parts.push((t.routing_mode ?? 'PARALLEL') === 'SEQUENTIAL' ? 'signs in order' : 'signs in any order');
  return parts.join(' · ');
}

function newKey(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c !== undefined && typeof c.randomUUID === 'function') return c.randomUUID();
  return `k-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

// "Use template" — the sender fills the variables the organization profile does not
// supply (and optionally names the first signer, who gets the template's signature area);
// Documents renders the frozen document and the envelope wizard opens on it.
function UseTemplate() {
  const { id = '' } = useParams();
  const { base, ctx, refreshCounts } = useWorkspace();
  const nav = useNavigate();
  const access = useTemplateAccess();
  const [template, setTemplate] = useState<SenderTemplate | null | undefined>(undefined);
  const [values, setValues] = useState<Record<string, string>>({});
  const [subject, setSubject] = useState('');
  const [signerName, setSignerName] = useState('');
  const [signerEmail, setSignerEmail] = useState('');
  // M-A6 §3.5 — one person per template role (role_key → name / email).
  const [people, setPeople] = useState<Record<string, { name: string; email: string }>>({});
  const [routing, setRouting] = useState<RoutingMode | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  // One key per attempt on this page: a retried click never renders a second document.
  const idempotencyKey = useRef(newKey());

  useEffect(() => {
    if (access !== 'ok') return;
    senderApi
      .templates()
      .then((r) => setTemplate(r.items.find((t) => t.template_id === id) ?? null))
      .catch((e: unknown) => {
        setError(errorMessage(e));
        setTemplate(null);
      });
  }, [access, id]);

  const senderVars = useMemo(() => (template ?? null)?.variables.filter((v) => v.source === 'SENDER') ?? [], [template]);
  const orgVars = useMemo(() => (template ?? null)?.variables.filter((v) => v.source === 'ORGANIZATION') ?? [], [template]);

  if (access !== 'ok') return <AccessGate access={access} />;
  if (!ctx.can_send) return <Unavailable title="You can’t create envelopes">Ask your organization admin for sending access.</Unavailable>;
  if (template === undefined) return <Loading />;
  if (template === null)
    return (
      <div className="sg-page">
        {error !== '' ? <ErrorBox>{error}</ErrorBox> : <ErrorBox>This template isn’t available to your organization.</ErrorBox>}
        <Link className="sg-back" to={`${base}/templates`}>
          Back to templates
        </Link>
      </div>
    );

  const missing = senderVars.filter((v) => (values[v.key] ?? '').trim() === '').map((v) => v.label);
  const signerPartial = (signerName.trim() === '') !== (signerEmail.trim() === '');
  // M-A6 §3.5 — role binding: every signing role needs a person; a copy role is optional
  // (both or neither); emails are distinct across everyone.
  const roles: TemplateRole[] = (template.signing?.roles ?? []).slice().sort((a, b) => a.order - b.order);
  const hasRoles = roles.length > 0;
  const personOf = (k: string) => people[k] ?? { name: '', email: '' };
  const unboundSigners = roles.filter((r) => r.kind === 'SIGNER' && (personOf(r.role_key).name.trim() === '' || personOf(r.role_key).email.trim() === '')).map((r) => r.label);
  const partialCopies = roles.filter((r) => r.kind === 'CC' && (personOf(r.role_key).name.trim() === '') !== (personOf(r.role_key).email.trim() === '')).map((r) => r.label);
  const duplicateEmail = (() => {
    const seen = new Set<string>();
    for (const r of roles) {
      const e = personOf(r.role_key).email.trim().toLowerCase();
      if (e === '') continue;
      if (seen.has(e)) return personOf(r.role_key).email.trim();
      seen.add(e);
    }
    return null;
  })();
  const roleProblem = !hasRoles
    ? null
    : unboundSigners.length > 0
      ? `Add a person for: ${unboundSigners.join(', ')}`
      : partialCopies.length > 0
        ? `Give a name and email for ${partialCopies.join(', ')}, or neither`
        : duplicateEmail !== null
          ? `${duplicateEmail} is used twice. Each person needs their own email address.`
          : null;
  const routingValue: RoutingMode = routing ?? template.signing?.routing_mode ?? 'PARALLEL';
  const messageValue = message ?? template.signing?.default_message ?? '';

  const create = async () => {
    setError('');
    setBusy(true);
    try {
      const filled: Record<string, string> = {};
      for (const v of senderVars) filled[v.key] = (values[v.key] ?? '').trim();
      const out = await senderApi.fromTemplate({
        template_id: template.template_id,
        values: filled,
        idempotency_key: idempotencyKey.current,
        ...(subject.trim() !== '' ? { subject: subject.trim() } : {}),
        ...(hasRoles
          ? {
              recipients: roles
                .filter((r) => r.kind === 'SIGNER')
                .map((r) => ({ role_key: r.role_key, name: personOf(r.role_key).name.trim(), email: personOf(r.role_key).email.trim() })),
              cc: roles
                .filter((r) => r.kind === 'CC' && personOf(r.role_key).email.trim() !== '')
                .map((r) => ({ role_key: r.role_key, name: personOf(r.role_key).name.trim(), email: personOf(r.role_key).email.trim() })),
              routing_mode: routingValue,
              message: messageValue.trim() === '' ? null : messageValue.trim(),
            }
          : signerName.trim() !== '' && signerEmail.trim() !== ''
            ? { signer: { name: signerName.trim(), email: signerEmail.trim() } }
            : {}),
      });
      refreshCounts();
      nav(`${base}/envelopes/${out.envelope.id}/edit?step=2`);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="sg-page sg-page--wide">
      <Link className="sg-back" to={`${base}/templates`}>
        Templates
      </Link>
      <h1 className="sg-h1">Use “{template.name}”</h1>
      <p className="sg-muted">
        {template.document_type.name} · {template.owner_scope === 'PLATFORM' ? 'Aramo default' : ctx.workspace === 'personal' ? 'Your template' : 'Your organization'} · v
        {template.version_number}. The document is
        created from this exact version{ctx.workspace === 'personal' ? '' : ' with your organization’s branding'}; you add signers and fields
        next.
      </p>
      <div className="sg-grid sg-grid--main">
        <section className="sg-card">
          <div className="sg-card__head">Fill in the template</div>
          <div className="sg-card__body sg-grid" style={{ gap: 12 }}>
            {senderVars.length === 0 ? <div className="sg-muted">This template needs no details from you.</div> : null}
            {senderVars.map((v) => (
              <Field key={v.key} label={v.label} htmlFor={`tv-${v.key}`} help={v.group !== '' ? v.group : undefined}>
                <TextIn
                  id={`tv-${v.key}`}
                  data-testid={`template-var-${v.key}`}
                  value={values[v.key] ?? ''}
                  maxLength={2000}
                  onChange={(e) => setValues((cur) => ({ ...cur, [v.key]: e.target.value }))}
                />
              </Field>
            ))}
            <Field label="Email subject (optional)" htmlFor="tpl-subject">
              <TextIn id="tpl-subject" value={subject} maxLength={ENVELOPE_SUBJECT_MAX} placeholder={template.signing?.default_subject ?? template.name} onChange={(e) => setSubject(e.target.value)} />
            </Field>
            {hasRoles ? null : (
              <>
                <div className="sg-grid sg-grid--2">
                  <Field label="First signer’s name (optional)" htmlFor="tpl-signer-name">
                    <TextIn id="tpl-signer-name" value={signerName} onChange={(e) => setSignerName(e.target.value)} />
                  </Field>
                  <Field label="First signer’s email (optional)" htmlFor="tpl-signer-email">
                    <TextIn id="tpl-signer-email" type="email" value={signerEmail} onChange={(e) => setSignerEmail(e.target.value)} />
                  </Field>
                </div>
                <div className="sg-help">The first signer gets the template’s signature area. You can add more signers and fields in the next steps.</div>
              </>
            )}
          </div>
        </section>
        {hasRoles ? (
          <section className="sg-card" data-testid="template-roles">
            <div className="sg-card__head">Who signs</div>
            <div className="sg-card__body sg-grid" style={{ gap: 12 }}>
              {roles.map((r) => (
                <div key={r.role_key} className="sg-grid" style={{ gap: 6 }} data-testid={`template-role-${r.role_key}`}>
                  <div className="sg-label">
                    {r.label}{' '}
                    <span className="sg-tag sg-tag--grey">{r.kind === 'SIGNER' ? 'Signs' : 'Receives a copy when signing is complete'}</span>
                  </div>
                  <div className="sg-grid sg-grid--2">
                    <Field label={r.kind === 'SIGNER' ? 'Name' : 'Name (optional)'} htmlFor={`role-name-${r.role_key}`}>
                      <TextIn
                        id={`role-name-${r.role_key}`}
                        data-testid={`role-name-${r.role_key}`}
                        value={personOf(r.role_key).name}
                        maxLength={200}
                        onChange={(e) => setPeople((p) => ({ ...p, [r.role_key]: { ...personOf(r.role_key), name: e.target.value } }))}
                      />
                    </Field>
                    <Field label={r.kind === 'SIGNER' ? 'Email' : 'Email (optional)'} htmlFor={`role-email-${r.role_key}`}>
                      <TextIn
                        id={`role-email-${r.role_key}`}
                        data-testid={`role-email-${r.role_key}`}
                        type="email"
                        value={personOf(r.role_key).email}
                        maxLength={254}
                        onChange={(e) => setPeople((p) => ({ ...p, [r.role_key]: { ...personOf(r.role_key), email: e.target.value } }))}
                      />
                    </Field>
                  </div>
                </div>
              ))}
              {roles.filter((r) => r.kind === 'SIGNER').length > 1 ? (
                <Field label="Signing order" htmlFor="tpl-routing">
                  <Sel id="tpl-routing" data-testid="template-routing" value={routingValue} onChange={(e) => setRouting(e.target.value as RoutingMode)}>
                    <option value="PARALLEL">Sign in any order</option>
                    <option value="SEQUENTIAL">Sign in the order above</option>
                  </Sel>
                </Field>
              ) : null}
              <Field label="Message to recipients (optional)" htmlFor="tpl-message">
                <Area id="tpl-message" data-testid="template-message" rows={3} maxLength={ENVELOPE_MESSAGE_MAX} value={messageValue} onChange={(e) => setMessage(e.target.value)} />
              </Field>
              <div className="sg-help">Each person signs in their own signature block. You can review the fields in the next steps.</div>
            </div>
          </section>
        ) : null}
        <section className="sg-card">
          <div className="sg-card__head">{ctx.workspace === 'personal' ? 'From your account' : 'From your organization'}</div>
          {orgVars.length === 0 ? <div className="sg-empty">Nothing from your {ctx.workspace === 'personal' ? 'account' : 'organization profile'} is used.</div> : null}
          {orgVars.map((v) => (
            <div key={v.key} className="sg-row">
              <div className="sg-row__main">
                <div className="sg-row__t">{v.label}</div>
                <div className="sg-row__s">{v.value}</div>
              </div>
            </div>
          ))}
        </section>
      </div>
      <div style={{ marginTop: 12 }}>
        <Btn onClick={() => setShowPreview((s) => !s)} aria-expanded={showPreview}>
          {showPreview ? 'Hide preview' : 'Preview with these details'}
        </Btn>
        {showPreview ? (
          <section className="sg-card" style={{ marginTop: 10 }}>
            <PreviewPanel template={template} values={Object.fromEntries(Object.entries(values).filter(([, v]) => v.trim() !== ''))} />
          </section>
        ) : null}
      </div>
      {error !== '' ? (
        <div style={{ marginTop: 10 }}>
          <ErrorBox>{error}</ErrorBox>
        </div>
      ) : null}
      <div className="sg-wizfoot">
        <Btn onClick={() => nav(`${base}/templates`)}>Cancel</Btn>
        <Btn
          variant="primary"
          data-testid="create-from-template"
          disabled={busy || missing.length > 0 || (!hasRoles && signerPartial) || roleProblem !== null}
          title={
            missing.length > 0
              ? `Fill in: ${missing.join(', ')}`
              : roleProblem !== null
                ? roleProblem
                : !hasRoles && signerPartial
                  ? 'Give the signer’s name and email, or neither'
                  : undefined
          }
          onClick={() => void create()}
        >
          {busy ? 'Creating…' : 'Create envelope'}
        </Btn>
      </div>
    </div>
  );
}

import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { safeErrorMessage, useSession, type Session } from '@aramo/fe-foundation';
import {
  canApproveTemplates,
  canAuthorTemplates,
  createOwnTemplate,
  fetchTemplateLibrary,
  useDocTemplateRoutes,
  type TemplateDocumentType,
  type TemplateLibraryItem,
} from '@aramo/document-templates-web';

import { DOCUMENT_TYPE_DESCRIPTION } from './templates-view';
import './templates.css';

// DOC-TEMPLATE-LIB-1 T-4 (§8.2; ADR-0034 D5) — "Create your own template": a new template owned
// by this organization, for a document type that can be configured, starting from a BLANK draft
// (no copy of an Aramo default, no link, no Aramo updates). The draft opens in the Template
// Studio; approving it (after a preview) makes it the template in use for its document type.
// ORG-UX-1 §4.1 — creating is authoring (document_template:author or :manage).
//
// TEMPLATES-UX-1 R-6 — reached from Our templates' Create template menu ("Start from blank"):
// document type as radio cards (configurable types only), a name of up to 120 characters with a
// counter and a same-name warning, the "starts blank" note, Cancel and Create draft. The server
// refuses a type that cannot be configured (D-8).

export const NAME_MAX = 120;

export function CreateOwnTemplate({
  sessionOverride,
  libraryFn = fetchTemplateLibrary,
  createFn = createOwnTemplate,
}: {
  readonly sessionOverride?: Session;
  readonly libraryFn?: typeof fetchTemplateLibrary;
  readonly createFn?: typeof createOwnTemplate;
}) {
  const sessionState = useSession();
  const session = sessionOverride ?? (sessionState.status === 'authenticated' ? sessionState.session : null);
  const canAuthor = canAuthorTemplates(session);
  const canManage = canApproveTemplates(session);
  const navigate = useNavigate();
  const routes = useDocTemplateRoutes();
  const [types, setTypes] = useState<readonly TemplateDocumentType[] | null>(null);
  const [own, setOwn] = useState<readonly TemplateLibraryItem[]>([]);
  const [typeId, setTypeId] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!canAuthor) return;
    libraryFn().then(
      (lib) => {
        const configurable = lib.document_types.filter((t) => t.configurable);
        setTypes(configurable);
        setOwn(lib.items.filter((i) => i.owner_scope === 'TENANT'));
        setTypeId((cur) => (cur === '' ? (configurable[0]?.id ?? '') : cur));
      },
      (err: unknown) => setError(safeErrorMessage(err, 'Could not load the document types.')),
    );
  }, [canAuthor, libraryFn]);

  if (!canAuthor) {
    return (
      <div className="ox-tpl ox-ot">
        <h1 className="ox-ot__h1">Create your own template</h1>
        <p className="ox-ot__muted" data-testid="dt-create-noaccess">
          You don’t have permission to create document templates.
        </p>
      </div>
    );
  }

  const trimmed = name.trim();
  const duplicate = trimmed !== '' && own.some((t) => t.document_type_id === typeId && t.name.trim().toLowerCase() === trimmed.toLowerCase());
  const typeName = types?.find((t) => t.id === typeId)?.name ?? '';
  const ready = !saving && trimmed.length > 0 && typeId !== '';

  const onSubmit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!ready) return;
    setSaving(true);
    setError('');
    try {
      const { template } = await createFn({ document_type_id: typeId, name: trimmed });
      navigate(routes.detail(template.id));
    } catch (err) {
      setError(safeErrorMessage(err, 'Could not create the template.'));
      setSaving(false);
    }
  };

  return (
    <div className="ox-tpl ox-ot" data-testid="dt-create">
      <Link className="ox-btn ox-btn--secondary ox-btn--sm ox-ot__back" to={routes.list}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M19 12H5M11 18l-6-6 6-6" />
        </svg>
        Our templates
      </Link>
      <div>
        <h1 className="ox-ot__h1">Create your own template</h1>
        <p className="ox-ot__muted">Choose the kind of document and name it. You’ll write it in Template Studio.</p>
      </div>
      <form className="ox-ot__card ox-ot__form" onSubmit={(e) => void onSubmit(e)} data-testid="dt-create-form">
        {error !== '' ? (
          <p className="ox-error" role="alert">
            {error}
          </p>
        ) : null}
        <div>
          <div className="ox-ot__label" id="dt-create-type-label">
            Document type
          </div>
          {types !== null && types.length === 0 ? (
            <p className="ox-ot__muted" data-testid="dt-create-notypes">
              No document type can be set up for your organization yet.
            </p>
          ) : null}
          <div role="radiogroup" aria-labelledby="dt-create-type-label" className="ox-ot__radios" data-testid="dt-create-type">
            {(types ?? []).map((t) => (
              <button
                key={t.id}
                type="button"
                role="radio"
                aria-checked={typeId === t.id}
                className="ox-ot__radio"
                onClick={() => setTypeId(t.id)}
                data-testid={`dt-create-type-${t.key}`}
              >
                <span className="ox-ot__radioring" aria-hidden="true">
                  <span />
                </span>
                <span className="ox-ot__radiotext">
                  <span className="ox-ot__menutitle">{t.name}</span>
                  {DOCUMENT_TYPE_DESCRIPTION[t.key] !== undefined ? <span className="ox-ot__menudesc">{DOCUMENT_TYPE_DESCRIPTION[t.key]}</span> : null}
                </span>
              </button>
            ))}
          </div>
        </div>
        <label className="ox-ot__field">
          <span className="ox-ot__namelabel">
            Name
            <span className={`ox-ot__counter${name.length >= NAME_MAX ? ' ox-ot__counter--max' : ''}`} data-testid="dt-create-count">
              {name.length}/{NAME_MAX}
            </span>
          </span>
          <input
            value={name}
            maxLength={NAME_MAX}
            onChange={(e) => setName(e.target.value)}
            placeholder="For example: Right to Represent – Healthcare"
            data-testid="dt-create-name"
          />
          {duplicate ? (
            <span className="ox-ot__warn" data-testid="dt-create-dup">
              A {typeName} template already has this name.
            </span>
          ) : null}
        </label>
        <p className="ox-ot__note">
          It starts blank and belongs to your organization, so Aramo won’t send updates for it.{' '}
          {canManage ? 'Nothing uses it until you approve it.' : 'Nothing uses it until an admin approves it.'}
        </p>
        <div className="ox-ot__formacts">
          <button type="button" className="ox-btn ox-btn--secondary" onClick={() => navigate(routes.list)}>
            Cancel
          </button>
          <button type="submit" className="ox-btn ox-btn--primary" disabled={!ready} data-testid="dt-create-submit">
            Create draft
          </button>
        </div>
      </form>
    </div>
  );
}

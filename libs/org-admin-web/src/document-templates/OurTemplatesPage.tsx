import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { safeErrorMessage, useToast, type Session } from '@aramo/fe-foundation';
import {
  canApproveTemplates,
  canAuthorTemplates,
  createDraftFromMaster,
  fetchTemplateLibrary,
  fmtDate,
  keepTemplateVersion,
  listFixedForms,
  listTemplateSelections,
  listTemplateVersions,
  previewTemplateVersion,
  resolveUserNames,
  signerRolesOf,
  setFixedFormHidden,
  setTemplateSelection,
  templateProductLabel,
  TEMPLATE_SYNC_COPY,
  useDocTemplateRoutes,
  versionLogoUrl,
  type StudioSigning,
  type TemplateDocumentType,
  type TemplateVersionView,
  type TenantFixedForm,
} from '@aramo/document-templates-web';

import { useMe } from '../me-api';
import { OrgModal, OrgPageHeader, SearchIcon } from '../ui/OrgPage';

import { SamplePreviewDialog } from './SamplePreviewDialog';
import { fetchTemplateNotices, noticeMessage, type TemplateWithdrawalNotice } from './notices-api';
import {
  activeFilterCount,
  buildTemplateCardRows,
  filterRows,
  groupByDocumentType,
  hasLegacySelection,
  needsAttention,
  NO_FILTERS,
  USE_STATUS_LABEL,
  useStatusLabel,
  type TemplateCardRow,
  type TemplateFilters,
  type TemplateSort,
  type TemplateUseStatus,
} from './templates-view';
import './templates.css';

// TEMPLATES-UX-1 (Directive v1.0 LOCKED 9a3efd9b; supersedes the ORG-UX-1 §6.8 table) — Our
// templates: a Create template menu; "Needs your attention" (open drafts and Aramo updates); tabs
// All · Needs attention · Drafts · Aramo forms, search, Sort and Filters; one card per document
// type with one status and one action per row; a details side panel. No approval request (PO
// ruling a) and no Compare (PO ruling b).
//
// R-2 / D-1 — the status is the SELECTION (one choice per document type and optional client,
// shared by every app): "In use" / "Approved · not in use" / "Draft vN" / "Not active". R-3 —
// "Use this one" (document_template:manage) calls the existing PUT selections. R-4 — the list
// reads the library only (its `draft` field); versions are read when the panel opens. R-5 — the
// Aramo update ("Aramo published v{n} on {date}"), Start a draft (author) and Keep ours (manage,
// Template-Sync-1 S-8). The server stays the boundary for every action (R-9).

export const LEGACY_BANNER_TEXT = 'You’re using an Aramo starting point. Adopt and approve your own version.';
export const TEAM_MEMBER = 'a team member';

const GALLERY_PATH = '/org/document-templates/gallery';
const NEW_PATH = '/org/document-templates/new';
const ATTENTION_SHOWN = 3;

type Tab = 'all' | 'attention' | 'drafts' | 'forms';

interface Ready {
  readonly status: 'ready';
  readonly rows: readonly TemplateCardRow[];
  readonly types: readonly TemplateDocumentType[];
  readonly legacy: boolean;
  readonly names: Readonly<Record<string, string>>;
}

type LoadState = { status: 'loading' } | { status: 'error'; message: string } | Ready;

interface Props {
  readonly session: Session;
  readonly libraryFn?: typeof fetchTemplateLibrary;
  readonly selectionsFn?: typeof listTemplateSelections;
  readonly versionsFn?: typeof listTemplateVersions;
  readonly previewFn?: typeof previewTemplateVersion;
  readonly namesFn?: typeof resolveUserNames;
  readonly noticesFn?: typeof fetchTemplateNotices;
  readonly formsFn?: typeof listFixedForms;
  readonly setHiddenFn?: typeof setFixedFormHidden;
  readonly selectFn?: typeof setTemplateSelection;
  readonly draftFromMasterFn?: typeof createDraftFromMaster;
  readonly keepFn?: typeof keepTemplateVersion;
}

const PILL_CLASS: Readonly<Record<TemplateUseStatus['kind'], string>> = {
  'in-use': 'ox-ot__pill--use',
  approved: 'ox-ot__pill--ok',
  draft: 'ox-ot__pill--draft',
  'not-active': 'ox-ot__pill--off',
};

function StatusPill({ status, testId }: { readonly status: TemplateUseStatus; readonly testId?: string }) {
  return (
    <span className={`ox-ot__pill ${PILL_CLASS[status.kind]}`} data-testid={testId}>
      <span className="ox-ot__dot" aria-hidden="true" />
      {useStatusLabel(status)}
    </span>
  );
}

function AppChips({ products }: { readonly products: readonly string[] }) {
  if (products.length === 0) return <span className="ox-ot__none">—</span>;
  return (
    <>
      {products.map((p) => (
        <span key={p} className="ox-ot__chip">
          {templateProductLabel(p)}
        </span>
      ))}
    </>
  );
}

export function OurTemplatesPage({
  session,
  libraryFn = fetchTemplateLibrary,
  selectionsFn = listTemplateSelections,
  versionsFn = listTemplateVersions,
  previewFn = previewTemplateVersion,
  namesFn = resolveUserNames,
  noticesFn = fetchTemplateNotices,
  formsFn = listFixedForms,
  setHiddenFn = setFixedFormHidden,
  selectFn = setTemplateSelection,
  draftFromMasterFn = createDraftFromMaster,
  keepFn = keepTemplateVersion,
}: Props) {
  const routes = useDocTemplateRoutes();
  const navigate = useNavigate();
  const toast = useToast();
  const canManage = canApproveTemplates(session);
  const canAuthor = canAuthorTemplates(session);
  const me = session.sub;

  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  const [notices, setNotices] = useState<readonly TemplateWithdrawalNotice[]>([]);
  const [forms, setForms] = useState<readonly TenantFixedForm[]>([]);
  const [tab, setTab] = useState<Tab>('all');
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<TemplateSort>('attention');
  const [filters, setFilters] = useState<TemplateFilters>(NO_FILTERS);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [attnAll, setAttnAll] = useState(false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [panel, setPanel] = useState<{ kind: 'template'; id: string } | { kind: 'form'; id: string } | null>(null);

  const refetch = useCallback(async () => {
    setLoad({ status: 'loading' });
    try {
      // Selections decide "In use"; a failed read leaves every approved template "not in use"
      // rather than breaking the page (the server still resolves by the stored selection).
      const [library, selections] = await Promise.all([libraryFn(), selectionsFn().catch(() => [])]);
      const rows = buildTemplateCardRows(library, selections);
      const ids = rows.map((r) => r.draft?.by).filter((x): x is string => x != null && x !== '');
      let names: Record<string, string> = {};
      if (ids.length > 0) {
        try {
          names = await namesFn(ids);
        } catch {
          names = {};
        }
      }
      setLoad({ status: 'ready', rows, types: library.document_types, legacy: hasLegacySelection(selections), names });
    } catch (err) {
      setLoad({ status: 'error', message: safeErrorMessage(err, 'Could not load your templates.') });
    }
  }, [libraryFn, selectionsFn, namesFn]);

  const loadForms = useCallback(async () => {
    // A failed read hides the Aramo forms card (Our templates stays usable).
    const list = await formsFn().catch((): readonly TenantFixedForm[] => []);
    setForms(Array.isArray(list) ? list : []);
  }, [formsFn]);

  useEffect(() => {
    void refetch();
    void loadForms();
    void noticesFn().then(setNotices, () => setNotices([]));
  }, [refetch, loadForms, noticesFn]);

  const ready = load.status === 'ready' ? load : null;
  const rows = useMemo(() => ready?.rows ?? [], [ready]);
  const nameOf = (id: string): string => (id === me ? 'you' : ready?.names[id] || TEAM_MEMBER);
  const attention = rows.filter(needsAttention);
  const drafts = rows.filter((r) => r.draft !== null);
  const myDrafts = drafts.filter((r) => r.draft?.by === me);

  const shownRows = useMemo(() => {
    const base = tab === 'attention' ? rows.filter(needsAttention) : tab === 'drafts' ? rows.filter((r) => r.draft !== null) : rows;
    return filterRows(base, q, filters);
  }, [rows, tab, q, filters]);
  const groups = useMemo(() => groupByDocumentType(shownRows, sort), [shownRows, sort]);
  const query = q.trim().toLowerCase();
  const shownForms = forms.filter((f) => query === '' || f.name.toLowerCase().includes(query));
  const showTemplates = tab !== 'forms';
  const showForms = (tab === 'all' && activeFilterCount(filters) === 0) || tab === 'forms';
  const fCount = activeFilterCount(filters);
  const noTemplates = ready !== null && rows.length === 0;
  const nothingMatches =
    ready !== null && !noTemplates && ((showTemplates && groups.length === 0 && !(showForms && shownForms.length > 0)) || (tab === 'forms' && shownForms.length === 0));

  const clearAll = () => {
    setQ('');
    setFilters(NO_FILTERS);
    setTab('all');
  };

  function rowAction(r: TemplateCardRow) {
    if (r.draft !== null) {
      const mine = r.draft.by === me;
      return (
        <Link
          className={mine ? 'ox-btn ox-btn--primary ox-btn--sm ox-ot__act' : 'ox-ot__quiet'}
          to={routes.detail(r.id)}
          aria-label={`${mine ? 'Continue' : 'Open draft'} ${r.name}`}
          data-testid={`ot-action-${r.id}`}
        >
          {mine ? 'Continue' : `Open draft v${r.draft.version}`}
        </Link>
      );
    }
    if (r.update !== null) {
      return (
        <button type="button" className="ox-btn ox-btn--secondary ox-btn--sm ox-ot__act" onClick={() => setPanel({ kind: 'template', id: r.id })} data-testid={`ot-action-${r.id}`}>
          Review update
        </button>
      );
    }
    return (
      <Link className="ox-ot__quiet" to={routes.detail(r.id)} aria-label={`Edit ${r.name}`} data-testid={`ot-action-${r.id}`}>
        Edit
      </Link>
    );
  }

  function detailLine(r: TemplateCardRow): string {
    const src = r.source === 'aramo' ? 'From Aramo' : 'Our own';
    const approved = r.approvedVersion !== null ? `v${r.approvedVersion} · approved ${fmtDate(r.approvedAt)}` : 'never approved';
    const draft = r.draft !== null && r.approvedVersion !== null ? ` · draft v${r.draft.version} open` : '';
    // Template-Sync-1 S-9 — a withdrawn Aramo default stays visible on the row.
    const withdrawn = r.update === null && r.masterBadge !== null ? ` · ${r.masterBadge}` : '';
    return `${src} · ${approved}${draft}${withdrawn}`;
  }

  const attnShown = attnAll ? attention : attention.slice(0, ATTENTION_SHOWN);
  const panelRow = panel?.kind === 'template' ? (rows.find((r) => r.id === panel.id) ?? null) : null;
  const panelForm = panel?.kind === 'form' ? (forms.find((f) => f.id === panel.id) ?? null) : null;
  const typeOptions = useMemo(() => {
    const present = new Set(rows.map((r) => r.documentTypeId));
    return (ready?.types ?? []).filter((t) => present.has(t.id));
  }, [rows, ready]);
  const productOptions = useMemo(() => [...new Set(rows.flatMap((r) => r.products))], [rows]);

  const tabs: ReadonlyArray<{ key: Tab; label: string; n: number }> = [
    { key: 'all', label: 'All', n: rows.length + forms.length },
    { key: 'attention', label: 'Needs attention', n: attention.length },
    { key: 'drafts', label: 'Drafts', n: drafts.length },
    ...(forms.length > 0 ? [{ key: 'forms' as const, label: 'Aramo forms', n: forms.length }] : []),
  ];

  return (
    <div className="ox-tpl ox-ot" data-testid="our-templates">
      <div className="ox-ot__headrow">
        <OrgPageHeader section="templates" />
        {canAuthor ? (
          <div className="ox-ot__create">
            <button
              type="button"
              className="ox-btn ox-btn--primary"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((o) => !o)}
              data-testid="ot-create"
            >
              Create template
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M6 9l6 6 6-6" />
              </svg>
            </button>
            {menuOpen ? (
              <>
                <div className="ox-ot__scrim" onClick={() => setMenuOpen(false)} aria-hidden="true" />
                <div role="menu" aria-label="Create template" className="ox-ot__menu" data-testid="ot-create-menu">
                  <button role="menuitem" type="button" className="ox-ot__menuitem" onClick={() => navigate(GALLERY_PATH)} data-testid="ot-create-aramo">
                    <span className="ox-ot__menutitle">Start from an Aramo template</span>
                    <span className="ox-ot__menudesc">Pick one in the Template gallery. Aramo tells you when it updates it.</span>
                  </button>
                  <button role="menuitem" type="button" className="ox-ot__menuitem" onClick={() => navigate(NEW_PATH)} data-testid="ot-create-blank">
                    <span className="ox-ot__menutitle">Start from blank</span>
                    <span className="ox-ot__menudesc">Write your own. Aramo won’t send updates for it.</span>
                  </button>
                </div>
              </>
            ) : null}
          </div>
        ) : null}
      </div>

      {ready?.legacy ? (
        <div className="ox-alert ox-alert--info ox-tpl__banner" role="status" data-testid="our-templates-legacy">
          {LEGACY_BANNER_TEXT}{' '}
          <Link className="ox-link" to={GALLERY_PATH}>
            Open the Template gallery
          </Link>
        </div>
      ) : null}
      {notices.map((n) => (
        <div className="ox-alert ox-alert--warn ox-tpl__banner" role="status" key={n.template_id} data-testid={`dt-notice-${n.template_id}`}>
          {noticeMessage(n, fmtDate, canManage)}
        </div>
      ))}

      {load.status === 'error' ? (
        <div className="ox-alert ox-alert--error ox-tpl__banner" role="alert">
          {load.message}{' '}
          <button type="button" className="ox-link" onClick={() => void refetch()}>
            Try again
          </button>
        </div>
      ) : null}
      {load.status === 'loading' ? (
        <p className="ox-ot__muted" aria-busy="true">
          Loading…
        </p>
      ) : null}

      {attention.length > 0 ? (
        <section aria-labelledby="ot-attn" className="ox-ot__attn" data-testid="ot-attention">
          <div id="ot-attn" className="ox-ot__eyebrow">
            {canManage ? 'Needs your attention' : 'Your to-do'}
          </div>
          <div className="ox-ot__card">
            {attnShown.map((r) => (
              <div className="ox-ot__attnrow" key={r.id} data-testid={`ot-attn-${r.id}`}>
                <span className={`ox-ot__adot ${r.draft !== null ? 'ox-ot__adot--draft' : 'ox-ot__adot--upd'}`} aria-hidden="true" />
                <span className="ox-ot__attntext">
                  <b>{r.name}</b>{' '}
                  <span className="ox-ot__muted">
                    {r.draft !== null
                      ? `Draft v${r.draft.version} started ${fmtDate(r.draft.at)} by ${nameOf(r.draft.by)}`
                      : `Aramo published v${r.update?.version ?? '?'}${r.update?.at != null ? ` on ${fmtDate(r.update.at)}` : ''}`}
                  </span>
                </span>
                {rowAction(r)}
              </div>
            ))}
            {attention.length > ATTENTION_SHOWN ? (
              <button type="button" className="ox-ot__more" onClick={() => setAttnAll((v) => !v)} data-testid="ot-attn-more">
                {attnAll ? 'Show fewer' : `Show ${attention.length - ATTENTION_SHOWN} more`}
              </button>
            ) : null}
          </div>
        </section>
      ) : null}

      {ready !== null && !canManage && canAuthor && rows.length > 0 && myDrafts.length === 0 ? (
        <p className="ox-ot__muted" data-testid="ot-author-nodrafts">
          You have no drafts. To change a template, choose <b>Edit</b>. Your changes stay a draft until an admin approves them.
        </p>
      ) : null}

      {noTemplates ? (
        <div className="ox-ot__card ox-ot__empty" data-testid="our-templates-empty">
          <div className="ox-ot__emptytitle">No templates yet</div>
          <div className="ox-ot__muted">Start from a ready-made Aramo template, or write your own.</div>
          <div className="ox-ot__emptyacts">
            <Link className="ox-btn ox-btn--secondary" to={GALLERY_PATH}>
              Browse the Template gallery
            </Link>
            {canAuthor ? (
              <Link className="ox-btn ox-btn--primary" to={NEW_PATH}>
                Start from blank
              </Link>
            ) : null}
          </div>
        </div>
      ) : null}

      {ready !== null && (rows.length > 0 || forms.length > 0) ? (
        <div className="ox-ot__toolbar">
          <div role="tablist" aria-label="Show" className="ox-ot__tabs">
            {tabs.map((t) => (
              <button
                key={t.key}
                type="button"
                role="tab"
                aria-selected={tab === t.key}
                className="ox-ot__tab"
                onClick={() => setTab(t.key)}
                data-testid={`ot-tab-${t.key}`}
              >
                {t.label} <span className="ox-ot__tabn">{t.n}</span>
              </button>
            ))}
          </div>
          <span className="ox-ot__search">
            <SearchIcon />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search templates" aria-label="Search templates" data-testid="ot-search" />
          </span>
          <label className="ox-ot__sort">
            Sort
            <select value={sort} onChange={(e) => setSort(e.target.value as TemplateSort)} aria-label="Sort" data-testid="ot-sort">
              <option value="attention">Needs attention first</option>
              <option value="recent">Recently changed</option>
              <option value="az">A–Z</option>
            </select>
          </label>
          <span className="ox-ot__filterwrap">
            <button
              type="button"
              className={`ox-ot__filterbtn${fCount > 0 ? ' ox-ot__filterbtn--on' : ''}`}
              aria-expanded={filtersOpen}
              onClick={() => setFiltersOpen((o) => !o)}
              data-testid="ot-filters"
            >
              Filters
              {fCount > 0 ? <span className="ox-ot__fcount">{fCount}</span> : null}
            </button>
            {filtersOpen ? (
              <>
                <div className="ox-ot__scrim" onClick={() => setFiltersOpen(false)} aria-hidden="true" />
                <div role="dialog" aria-label="Filters" className="ox-ot__popover" data-testid="ot-filters-panel">
                  <label className="ox-ot__field">
                    <span>Document type</span>
                    <select value={filters.documentTypeId} onChange={(e) => setFilters({ ...filters, documentTypeId: e.target.value })} data-testid="ot-filter-type">
                      <option value="">Any</option>
                      {typeOptions.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="ox-ot__field">
                    <span>Used in</span>
                    <select value={filters.product} onChange={(e) => setFilters({ ...filters, product: e.target.value })} data-testid="ot-filter-product">
                      <option value="">Any app</option>
                      {productOptions.map((p) => (
                        <option key={p} value={p}>
                          {templateProductLabel(p)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="ox-ot__field">
                    <span>Source</span>
                    <select
                      value={filters.source}
                      onChange={(e) => setFilters({ ...filters, source: e.target.value as TemplateFilters['source'] })}
                      data-testid="ot-filter-source"
                    >
                      <option value="">Any</option>
                      <option value="aramo">From Aramo</option>
                      <option value="ours">Our own</option>
                    </select>
                  </label>
                  <label className="ox-ot__field">
                    <span>Status</span>
                    <select
                      value={filters.status}
                      onChange={(e) => setFilters({ ...filters, status: e.target.value as TemplateFilters['status'] })}
                      data-testid="ot-filter-status"
                    >
                      <option value="">Any</option>
                      {(Object.keys(USE_STATUS_LABEL) as TemplateUseStatus['kind'][]).map((k) => (
                        <option key={k} value={k}>
                          {USE_STATUS_LABEL[k]}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="ox-ot__popfoot">
                    <button type="button" className="ox-ot__linkbtn" onClick={() => setFilters(NO_FILTERS)}>
                      Clear all
                    </button>
                    <button type="button" className="ox-btn ox-btn--secondary ox-btn--sm" onClick={() => setFiltersOpen(false)}>
                      Done
                    </button>
                  </div>
                </div>
              </>
            ) : null}
          </span>
        </div>
      ) : null}

      {showTemplates
        ? groups.map((g) => {
            const open = !collapsed.has(g.documentTypeId) || query !== '' || fCount > 0;
            return (
              <section key={g.documentTypeId} aria-label={g.name} className="ox-ot__card" data-testid={`ot-group-${g.documentTypeId}`}>
                <button
                  type="button"
                  className="ox-ot__grouphead"
                  aria-expanded={open}
                  onClick={() =>
                    setCollapsed((cur) => {
                      const next = new Set(cur);
                      if (next.has(g.documentTypeId)) next.delete(g.documentTypeId);
                      else next.add(g.documentTypeId);
                      return next;
                    })
                  }
                >
                  <span className="ox-ot__groupname">{g.name}</span>
                  <span className="ox-ot__groupn">{g.rows.length}</span>
                  <svg className={`ox-ot__chev${open ? '' : ' ox-ot__chev--shut'}`} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M6 9l6 6 6-6" />
                  </svg>
                </button>
                {open
                  ? g.rows.map((r) => (
                      <div className="ox-ot__row" key={r.id} onClick={() => setPanel({ kind: 'template', id: r.id })} data-testid={`our-template-${r.id}`}>
                        <span className="ox-ot__namecell">
                          <button
                            type="button"
                            className="ox-ot__name"
                            title={r.name}
                            aria-label={`Open details for ${r.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              setPanel({ kind: 'template', id: r.id });
                            }}
                          >
                            {r.name}
                          </button>
                          <span className="ox-ot__meta" data-testid={`our-template-meta-${r.id}`}>
                            {detailLine(r)}
                          </span>
                        </span>
                        <span className="ox-ot__apps">
                          <AppChips products={r.products} />
                        </span>
                        <span>
                          <StatusPill status={r.status} testId={`our-template-status-${r.id}`} />
                        </span>
                        <span className="ox-ot__actcell" onClick={(e) => e.stopPropagation()}>
                          {rowAction(r)}
                        </span>
                      </div>
                    ))
                  : null}
              </section>
            );
          })
        : null}

      {showForms && shownForms.length > 0 ? (
        <section aria-label="Aramo forms" className="ox-ot__card" data-testid="aramo-forms">
          <div className="ox-ot__grouphead ox-ot__grouphead--static">
            <span className="ox-ot__groupname">Aramo forms</span>
            <span className="ox-ot__groupn">{shownForms.length}</span>
            <span className="ox-ot__groupnote">· provided by Aramo, read-only</span>
          </div>
          {shownForms.map((f) => (
            <div className="ox-ot__row" key={f.id} onClick={() => setPanel({ kind: 'form', id: f.id })} data-testid={`aramo-form-${f.id}`}>
              <span className="ox-ot__namecell">
                <button
                  type="button"
                  className="ox-ot__name"
                  aria-label={`Open details for ${f.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setPanel({ kind: 'form', id: f.id });
                  }}
                >
                  {f.name}
                </button>
                <span className="ox-ot__meta">
                  Read-only · v{f.version_number}
                  {f.withdraw_effective_at !== null ? ` · withdrawn from ${fmtDate(f.withdraw_effective_at)}` : ''}
                </span>
              </span>
              <span className="ox-ot__apps">
                <AppChips products={f.products} />
              </span>
              <span>
                <span className={`ox-ot__pill ${f.hidden ? 'ox-ot__pill--off' : 'ox-ot__pill--use'}`}>
                  <span className="ox-ot__dot" aria-hidden="true" />
                  {f.hidden ? 'Hidden' : 'Active'}
                </span>
              </span>
              <span className="ox-ot__actcell" onClick={(e) => e.stopPropagation()}>
                <Link className="ox-ot__quiet" to={`/org/document-templates/forms/${encodeURIComponent(f.id)}`} aria-label={`Preview ${f.name}`}>
                  Preview
                </Link>
              </span>
            </div>
          ))}
        </section>
      ) : null}

      {nothingMatches ? (
        <div className="ox-ot__card ox-ot__empty" data-testid="ot-nothing-matches">
          <div className="ox-ot__emptytitle">Nothing matches</div>
          <div className="ox-ot__muted">Try another name, or clear the filters.</div>
          <div className="ox-ot__emptyacts">
            <button type="button" className="ox-btn ox-btn--secondary ox-btn--sm" onClick={clearAll}>
              Clear filters
            </button>
          </div>
        </div>
      ) : null}

      {panelRow !== null && ready !== null ? (
        <TemplatePanel
          row={panelRow}
          rows={rows}
          canAuthor={canAuthor}
          canManage={canManage}
          me={me}
          names={ready.names}
          versionsFn={versionsFn}
          previewFn={previewFn}
          namesFn={namesFn}
          selectFn={selectFn}
          draftFromMasterFn={draftFromMasterFn}
          keepFn={keepFn}
          onClose={() => setPanel(null)}
          onChanged={(message) => {
            toast.show(message);
            setPanel(null);
            void refetch();
          }}
          onStarted={(message) => {
            toast.show(message);
            navigate(routes.detail(panelRow.id));
          }}
          studioHref={routes.detail(panelRow.id)}
        />
      ) : null}
      {panelForm !== null ? (
        <FormPanel
          form={panelForm}
          canManage={canManage}
          setHiddenFn={setHiddenFn}
          onClose={() => setPanel(null)}
          onChanged={(next) => {
            setForms((cur) => cur.map((x) => (x.id === next.id ? next : x)));
            toast.show(next.hidden ? `${next.name} is hidden. It is no longer offered when sending.` : `${next.name} is shown again.`);
          }}
        />
      ) : null}
    </div>
  );
}

// ── The side panel (460px, right, with a backdrop; Esc closes) ────────────────────────────────

/** A version's signing roles (rtr-html-v1 `field_schema.signing`), when present. */
function signingOf(fieldSchema: unknown): StudioSigning | null {
  if (fieldSchema === null || typeof fieldSchema !== 'object') return null;
  const s = (fieldSchema as { signing?: unknown }).signing;
  return s !== null && typeof s === 'object' && Array.isArray((s as { roles?: unknown }).roles) ? (s as StudioSigning) : null;
}

function SidePanel({ label, eyebrow, onClose, children, footer, testId, blocked = false }: {
  readonly label: string;
  /** A dialog is open on top: Esc closes that, never the panel under it. */
  readonly blocked?: boolean;
  readonly eyebrow: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
  readonly footer: ReactNode;
  readonly testId: string;
}) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !blocked) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, blocked]);
  return (
    <>
      <div className="ox-ot__backdrop" onClick={onClose} aria-hidden="true" />
      <aside role="dialog" aria-modal="true" aria-label={label} className="ox-ot__panel" data-testid={testId}>
        <div className="ox-ot__panelhead">
          <span className="ox-ot__eyebrow">{eyebrow}</span>
          <button ref={closeRef} type="button" className="ox-ot__close" aria-label="Close" onClick={onClose}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
        <div className="ox-ot__panelbody">{children}</div>
        <div className="ox-ot__panelfoot">{footer}</div>
      </aside>
    </>
  );
}

function TemplatePanel({
  row,
  rows,
  canAuthor,
  canManage,
  me,
  names,
  versionsFn,
  previewFn,
  namesFn,
  selectFn,
  draftFromMasterFn,
  keepFn,
  onClose,
  onChanged,
  onStarted,
  studioHref,
}: {
  readonly row: TemplateCardRow;
  readonly rows: readonly TemplateCardRow[];
  readonly canAuthor: boolean;
  readonly canManage: boolean;
  readonly me: string;
  readonly names: Readonly<Record<string, string>>;
  readonly versionsFn: typeof listTemplateVersions;
  readonly previewFn: typeof previewTemplateVersion;
  readonly namesFn: typeof resolveUserNames;
  readonly selectFn: typeof setTemplateSelection;
  readonly draftFromMasterFn: typeof createDraftFromMaster;
  readonly keepFn: typeof keepTemplateVersion;
  readonly onClose: () => void;
  readonly onChanged: (message: string) => void;
  /** A draft was started from Aramo's version: tell the user, then open it in the Studio. */
  readonly onStarted: (message: string) => void;
  readonly studioHref: string;
}) {
  const [versions, setVersions] = useState<readonly TemplateVersionView[] | null>(null);
  const [vNames, setVNames] = useState<Readonly<Record<string, string>>>(names);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmUse, setConfirmUse] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const orgName = useMe()?.tenant.display_name ?? '';

  // R-4 — the versions are read only when the panel opens.
  useEffect(() => {
    let live = true;
    setVersions(null);
    versionsFn(row.id).then(
      async (list) => {
        if (!live) return;
        setVersions(list);
        const ids = list.flatMap((v) => [v.activated_by, v.created_by]).filter((x): x is string => x != null && x !== '' && names[x] === undefined);
        if (ids.length > 0) {
          const more = await namesFn(ids).catch(() => ({}));
          if (live) setVNames({ ...names, ...more });
        }
      },
      () => {
        if (live) setVersions([]);
      },
    );
    return () => {
      live = false;
    };
  }, [row.id, versionsFn, namesFn, names]);

  const nameOf = (id: string | null): string => (id === null ? TEAM_MEMBER : id === me ? 'you' : vNames[id] || TEAM_MEMBER);
  const current = versions?.find((v) => v.status === 'ACTIVE') ?? null;
  // PO 2026-12-17 — Preview with sample data: the open draft only (the server's sample render is
  // DRAFT-only and needs document_template:author; it records the preview, as the Studio does).
  const draftVersion = versions?.find((v) => v.status === 'DRAFT') ?? null;
  const draftId = draftVersion?.id ?? null;
  const loadPreview = useCallback(() => previewFn(draftId ?? ''), [previewFn, draftId]);
  const inUseOther = rows.find((r) => r.documentTypeId === row.documentTypeId && r.id !== row.id && r.status.kind === 'in-use') ?? null;

  async function run(fn: () => Promise<unknown>, done: string, failed: string) {
    setBusy(true);
    setError('');
    try {
      await fn();
      onChanged(done);
    } catch (err) {
      setError(safeErrorMessage(err, failed));
      setBusy(false);
    }
  }

  async function startFromAramo() {
    setBusy(true);
    setError('');
    try {
      const draft = await draftFromMasterFn(row.id);
      onStarted(TEMPLATE_SYNC_COPY.draftStarted(draft.version_number));
    } catch (err) {
      setError(row.draft !== null ? TEMPLATE_SYNC_COPY.draftExists : safeErrorMessage(err, TEMPLATE_SYNC_COPY.startFailed));
      setBusy(false);
    }
  }

  const useLine =
    row.status.kind === 'in-use'
      ? 'Yes. The ATS sends it, and Sign offers it as the default.'
      : row.status.kind === 'approved'
        ? `No${inUseOther !== null ? `: ${inUseOther.name} is in use` : ''}.${row.signCanStillChoose ? ' Sign senders can still choose it.' : ''}`
        : 'No. It has no approved version.';

  const main =
    row.draft !== null ? (
      <Link className="ox-btn ox-btn--primary" to={studioHref} data-testid="ot-panel-main">
        {row.draft.by === me ? 'Continue' : `Open draft v${row.draft.version}`}
      </Link>
    ) : (
      <Link className="ox-btn ox-btn--primary" to={studioHref} data-testid="ot-panel-main">
        {canAuthor ? 'Edit' : 'Open'}
      </Link>
    );

  return (
    <SidePanel
      label={row.name}
      eyebrow={row.typeName}
      onClose={onClose}
      testId="ot-panel"
      blocked={confirmUse || previewing}
      footer={
        <>
          {canAuthor && row.draft !== null ? (
            <button
              type="button"
              className="ox-btn ox-btn--secondary"
              onClick={() => setPreviewing(true)}
              disabled={draftId === null}
              data-testid="ot-preview-sample"
            >
              Preview with sample data
            </button>
          ) : null}
          {canManage && row.status.kind === 'approved' ? (
            <button type="button" className="ox-btn ox-btn--secondary" onClick={() => setConfirmUse(true)} disabled={busy} data-testid="ot-use-this">
              Use this one
            </button>
          ) : null}
          <span className="ox-ot__spacer" />
          {main}
        </>
      }
    >
      <div>
        <h2 className="ox-ot__ptitle">{row.name}</h2>
        <div className="ox-ot__psub">
          <StatusPill status={row.status} testId="ot-panel-status" />
          <span className="ox-ot__muted">{row.source === 'aramo' ? 'From Aramo' : 'Our own'}</span>
        </div>
      </div>
      <dl className="ox-ot__facts">
        <dt>Approved version</dt>
        <dd data-testid="ot-fact-approved">
          {row.approvedVersion === null
            ? 'None yet'
            : `v${row.approvedVersion} · ${fmtDate(current?.activated_at ?? row.approvedAt)}${current !== null ? ` by ${nameOf(current.activated_by)}` : ''}`}
        </dd>
        <dt>Draft</dt>
        <dd>{row.draft === null ? 'None' : `v${row.draft.version} · started ${fmtDate(row.draft.at)} by ${nameOf(row.draft.by)}`}</dd>
        <dt>In use</dt>
        <dd data-testid="ot-fact-inuse">{useLine}</dd>
        <dt>Used in</dt>
        <dd>
          <AppChips products={row.products} />
        </dd>
        <dt>Source</dt>
        <dd>
          {row.source === 'aramo'
            ? `Adopted from Aramo${row.basedOnAramoVersion !== null ? ` · based on Aramo v${row.basedOnAramoVersion}` : ''}`
            : 'Written by your organization. Aramo doesn’t send updates for it.'}
        </dd>
      </dl>

      {row.update !== null ? (
        <div className="ox-ot__update" data-testid="ot-update">
          <div className="ox-ot__updtitle">
            Aramo published v{row.update.version ?? '?'}
            {row.update.at !== null ? ` on ${fmtDate(row.update.at)}` : ''}
          </div>
          <div className="ox-ot__muted">{TEMPLATE_SYNC_COPY.noticeUnchanged}</div>
          <div className="ox-ot__updacts">
            {canAuthor ? (
              <button type="button" className="ox-btn ox-btn--primary ox-btn--sm" onClick={() => void startFromAramo()} disabled={busy} data-testid="ot-start-from-aramo">
                Start a draft from Aramo’s version
              </button>
            ) : null}
            {canManage ? (
              <button
                type="button"
                className="ox-btn ox-btn--secondary ox-btn--sm"
                onClick={() => void run(() => keepFn(row.id), TEMPLATE_SYNC_COPY.kept, TEMPLATE_SYNC_COPY.keepFailed)}
                disabled={busy}
                data-testid="ot-keep-ours"
              >
                Keep ours
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {error !== '' ? (
        <p className="ox-error" role="alert">
          {error}
        </p>
      ) : null}

      <div>
        <div className="ox-ot__label">Versions</div>
        {versions === null ? (
          <p className="ox-ot__muted">Loading…</p>
        ) : versions.length === 0 ? (
          <p className="ox-ot__muted">No versions.</p>
        ) : (
          <div className="ox-ot__versions" data-testid="ot-versions">
            {[...versions]
              .sort((a, b) => b.version_number - a.version_number)
              .map((v) => (
                <div className="ox-ot__version" key={v.id}>
                  <span className="ox-mono">v{v.version_number}</span>
                  <span className={`ox-ot__vst ox-ot__vst--${v.status.toLowerCase()}`}>{v.status === 'ACTIVE' ? 'Approved' : v.status === 'DRAFT' ? 'Draft' : 'Retired'}</span>
                  <span className="ox-ot__vwhen">
                    {v.status === 'ACTIVE' || v.status === 'RETIRED'
                      ? `${fmtDate(v.activated_at)}${v.activated_by !== null ? ` · ${nameOf(v.activated_by)}` : ''}`
                      : `${fmtDate(v.created_at)} · ${nameOf(v.created_by)}`}
                  </span>
                </div>
              ))}
          </div>
        )}
      </div>

      {confirmUse ? (
        <OrgModal
          open={confirmUse}
          onOpenChange={(open) => {
            if (!open && !busy) setConfirmUse(false);
          }}
          title={`Use ${row.name} for ${row.typeName}?`}
          subtitle="One template is in use for each document type."
          testId="ot-use-modal"
          footer={
            <>
              <button type="button" className="ox-btn ox-btn--secondary" onClick={() => setConfirmUse(false)} disabled={busy}>
                Cancel
              </button>
              <button
                type="button"
                className="ox-btn ox-btn--primary"
                disabled={busy}
                data-testid="ot-use-confirm"
                onClick={() =>
                  void run(
                    () => selectFn({ document_type_id: row.documentTypeId, client_id: row.clientId, template_id: row.id }),
                    `${row.name} is now in use for ${row.typeName}.`,
                    'Could not change the template in use.',
                  )
                }
              >
                Use this one
              </button>
            </>
          }
        >
          <p className="ox-tpl__modaltext">The ATS will send this template from now on, and Sign will offer it as the default.</p>
          {error !== '' ? (
            <p className="ox-error" role="alert">
              {error}
            </p>
          ) : null}
        </OrgModal>
      ) : null}
      {previewing && draftVersion !== null ? (
        <SamplePreviewDialog
          name={row.name}
          versionLabel={`Draft v${draftVersion.version_number}`}
          templateId={row.id}
          load={loadPreview}
          orgName={orgName}
          letterheadOf={(p) => (p.logo != null ? { src: versionLogoUrl(draftVersion.id, p.logo.asset_id), tenantName: orgName } : null)}
          signatureRoles={signerRolesOf(signingOf(draftVersion.field_schema))}
          actions={
            <Link className="ox-btn ox-btn--primary" to={studioHref} data-testid="sample-preview-studio">
              Edit in Template Studio
            </Link>
          }
          onClose={() => setPreviewing(false)}
        />
      ) : null}
    </SidePanel>
  );
}

function FormPanel({
  form,
  canManage,
  setHiddenFn,
  onClose,
  onChanged,
}: {
  readonly form: TenantFixedForm;
  readonly canManage: boolean;
  readonly setHiddenFn: typeof setFixedFormHidden;
  readonly onClose: () => void;
  readonly onChanged: (next: TenantFixedForm) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function toggle() {
    setBusy(true);
    setError('');
    try {
      onChanged(await setHiddenFn(form.id, !form.hidden));
    } catch (err) {
      setError(safeErrorMessage(err, 'Could not change this form.'));
    } finally {
      setBusy(false);
    }
  }
  return (
    <SidePanel
      label={form.name}
      eyebrow="Aramo form"
      onClose={onClose}
      testId="ot-form-panel"
      footer={
        <>
          <Link className="ox-btn ox-btn--secondary" to={`/org/document-templates/forms/${encodeURIComponent(form.id)}`}>
            Preview
          </Link>
          {canManage ? (
            <button
              type="button"
              className={`ox-ot__linkbtn${form.hidden ? '' : ' ox-ot__linkbtn--danger'}`}
              onClick={() => void toggle()}
              disabled={busy}
              aria-label={`${form.hidden ? 'Show' : 'Hide'} ${form.name}`}
              data-testid={`aramo-form-toggle-${form.id}`}
            >
              {form.hidden ? 'Show in apps' : 'Hide from apps'}
            </button>
          ) : null}
        </>
      }
    >
      <div>
        <h2 className="ox-ot__ptitle">{form.name}</h2>
        <div className="ox-ot__psub">
          <span className={`ox-ot__pill ${form.hidden ? 'ox-ot__pill--off' : 'ox-ot__pill--use'}`}>
            <span className="ox-ot__dot" aria-hidden="true" />
            {form.hidden ? 'Hidden' : 'Active'}
          </span>
          <span className="ox-ot__muted">Provided by Aramo</span>
        </div>
      </div>
      <dl className="ox-ot__facts">
        <dt>Version</dt>
        <dd>v{form.version_number}</dd>
        <dt>Pages</dt>
        <dd>{form.page_count}</dd>
        <dt>Used in</dt>
        <dd>
          <AppChips products={form.products} />
        </dd>
        <dt>Updated</dt>
        <dd>{form.withdraw_effective_at !== null ? `Withdrawn from ${fmtDate(form.withdraw_effective_at)}` : fmtDate(form.updated_at)}</dd>
      </dl>
      <p className="ox-ot__note">
        Aramo forms are used as they are: they can’t be edited or copied.{' '}
        {form.hidden ? 'A hidden form is not offered when sending.' : 'Hide it if your organization doesn’t use it.'}
      </p>
      {error !== '' ? (
        <p className="ox-error" role="alert">
          {error}
        </p>
      ) : null}
    </SidePanel>
  );
}

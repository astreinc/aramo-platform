import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { safeErrorMessage, useToast, type Session } from '@aramo/fe-foundation';
import {
  adoptTemplate,
  canAuthorTemplates,
  fetchTemplateLibrary,
  previewTemplateDefault,
  templateProductLabel,
  useDocTemplateRoutes,
  type TemplateLibraryView,
} from '@aramo/document-templates-web';

import { ORG_SECTION_INTRO } from '../sections';
import { OrgModal, OrgPageHeader, SearchIcon } from '../ui/OrgPage';

import { SamplePreviewDialog } from './SamplePreviewDialog';
import { buildGalleryCards, categoryCounts, galleryCategories, galleryProducts, productCounts, type GalleryCard, type GalleryCategory } from './templates-view';
import './templates.css';

// TEMPLATES-UX-1 (Directive v1.0 LOCKED 9a3efd9b) — the Template gallery: tabs Available · In Our
// templates · All, search, product chips (TEMPLATE-PRODUCT-1 §6.4) and category chips, compact
// cards grouped by category ("Show all n"), and a details side panel. Still BACKEND-DRIVEN
// (TEMPLATE-STUDIO-1 S-2): one card per published Aramo default from the library; no "Coming
// soon" cards (D-7). D-5 — the panel shows the current Aramo version and who signs it; no date
// added, recommended order, page count or first-page image.
//
// D-6 + conforming amendment (§7 C-3) — a card opens the side panel; "Preview with sample data"
// (PO 2026-12-17) opens the server's sample render in place (SamplePreviewDialog), with a link to
// the read-only Studio (unchanged), and Adopt from the panel always goes through the
// same confirmation, which carries the ORG-UX-1 §5.5 responsibility sentence (also in the
// header).

/** ORG-UX-1 §5.5 — the responsibility sentence (gallery header + Adopt confirmation). */
export const RESPONSIBILITY_SENTENCE = 'Your organization is responsible for the content of any template it approves.';

/** Cards shown per category before "Show all n" (when no category is chosen). */
export const CARDS_PER_CATEGORY = 6;

type Tab = 'available' | 'ours' | 'all';
type Filter = 'All' | GalleryCategory;

type LoadState = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; library: TemplateLibraryView };

interface Props {
  readonly session: Session;
  readonly libraryFn?: typeof fetchTemplateLibrary;
  readonly adoptFn?: typeof adoptTemplate;
  readonly previewFn?: typeof previewTemplateDefault;
}

export function TemplateGalleryPage({ session, libraryFn = fetchTemplateLibrary, adoptFn = adoptTemplate, previewFn = previewTemplateDefault }: Props) {
  const navigate = useNavigate();
  const routes = useDocTemplateRoutes();
  const toast = useToast();
  const canAuthor = canAuthorTemplates(session);
  // Client-side, never persisted. Until chosen: Available when something is adoptable, else All.
  const [tabChoice, setTab] = useState<Tab | null>(null);
  const [filter, setFilter] = useState<Filter>('All');
  const [productFilter, setProductFilter] = useState<string>('All');
  const [q, setQ] = useState('');
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [panelId, setPanelId] = useState<string | null>(null);
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });

  const refetch = useCallback(async () => {
    setLoad({ status: 'loading' });
    try {
      setLoad({ status: 'ready', library: await libraryFn() });
    } catch (err) {
      setLoad({ status: 'error', message: safeErrorMessage(err, 'Could not load the template gallery.') });
    }
  }, [libraryFn]);

  useEffect(() => {
    void refetch();
  }, [refetch]);

  const cards = useMemo(() => (load.status === 'ready' ? buildGalleryCards(load.library) : []), [load]);
  const products = useMemo(() => (load.status === 'ready' ? galleryProducts(load.library) : []), [load]);
  const query = q.trim().toLowerCase();
  const tab: Tab = tabChoice ?? (cards.some((c) => c.state.kind === 'adoptable') ? 'available' : 'all');
  const byTab = cards.filter((c) => (tab === 'available' ? c.state.kind === 'adoptable' : tab === 'ours' ? c.state.kind === 'in-ours' : true));
  const bySearch = byTab.filter((c) => query === '' || c.name.toLowerCase().includes(query) || c.description.toLowerCase().includes(query));
  const pCounts = productCounts(bySearch, products);
  const productActive = productFilter !== 'All' && !products.includes(productFilter as (typeof products)[number]) ? 'All' : productFilter;
  const byProduct = bySearch.filter((c) => productActive === 'All' || c.products.includes(productActive));
  const counts = categoryCounts(byProduct);
  const chips = galleryCategories(byProduct);
  const active: Filter = filter !== 'All' && (counts[filter] ?? 0) === 0 ? 'All' : filter;
  const shown = byProduct.filter((c) => active === 'All' || c.category === active);
  const sections = galleryCategories(shown).map((cat) => ({
    name: cat,
    cards: shown.filter((c) => c.category === cat).sort((a, b) => a.name.localeCompare(b.name)),
  }));
  const introHasSentence = ORG_SECTION_INTRO.gallery.includes(RESPONSIBILITY_SENTENCE);
  const panelCard = panelId === null ? null : (cards.find((c) => c.id === panelId) ?? null);
  const tabs: ReadonlyArray<{ key: Tab; label: string; n: number }> = [
    { key: 'available', label: 'Available', n: cards.filter((c) => c.state.kind === 'adoptable').length },
    { key: 'ours', label: 'In Our templates', n: cards.filter((c) => c.state.kind === 'in-ours').length },
    { key: 'all', label: 'All', n: cards.length },
  ];
  const reset = () => {
    setTab('all');
    setFilter('All');
    setProductFilter('All');
    setQ('');
  };

  return (
    <div className="ox-tpl ox-ot" data-testid="template-gallery">
      <OrgPageHeader section="gallery" />
      {introHasSentence ? null : <p className="ox-tpl__intro-extra">{RESPONSIBILITY_SENTENCE}</p>}

      {load.status === 'error' ? (
        <div className="ox-alert ox-alert--error ox-tpl__banner" role="alert">
          {load.message}{' '}
          <button type="button" className="ox-link" onClick={() => void refetch()}>
            Try again
          </button>
        </div>
      ) : null}

      {load.status === 'ready' && cards.length === 0 ? (
        <p className="ox-gal__empty" data-testid="gallery-empty">
          No Aramo templates are published yet.
        </p>
      ) : null}

      {cards.length > 0 ? (
        <div className="ox-ot__filters">
          <div className="ox-ot__toolbar">
            <div role="tablist" aria-label="Show" className="ox-ot__tabs">
              {tabs.map((t) => (
                <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} className="ox-ot__tab" onClick={() => setTab(t.key)} data-testid={`gallery-tab-${t.key}`}>
                  {t.label} <span className="ox-ot__tabn">{t.n}</span>
                </button>
              ))}
            </div>
            <span className="ox-ot__search">
              <SearchIcon />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Search ${cards.length} templates`} aria-label="Search templates" data-testid="gallery-search" />
            </span>
          </div>
          {products.length > 0 ? (
            <div role="toolbar" aria-label="Filter by product" className="ox-gal__chips" data-testid="gallery-product-chips">
              {(['All', ...products] as const).map((p) => (
                <button
                  key={p}
                  type="button"
                  className="ox-gal__chip"
                  aria-pressed={productActive === p}
                  onClick={() => setProductFilter(p)}
                  data-testid={`gallery-product-chip-${p}`}
                >
                  {p === 'All' ? 'All apps' : templateProductLabel(p)}
                  <span className="ox-gal__chipcount">{pCounts[p] ?? 0}</span>
                </button>
              ))}
            </div>
          ) : null}
          <div role="toolbar" aria-label="Filter by category" className="ox-gal__chips">
            {(['All', ...chips] as const).map((c) => (
              <button key={c} type="button" className="ox-gal__chip" aria-pressed={active === c} onClick={() => setFilter(c)} data-testid={`gallery-chip-${c}`}>
                {c}
                <span className="ox-gal__chipcount">{counts[c] ?? 0}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div className="ox-gal__sections" aria-busy={load.status === 'loading'}>
        {sections.map((s) => {
          const all = active !== 'All' || expanded.has(s.name);
          const visible = all ? s.cards : s.cards.slice(0, CARDS_PER_CATEGORY);
          return (
            <section key={s.name} aria-label={s.name} className="ox-gal__section">
              <div className="ox-gal__sechead">
                <h2>{s.name}</h2>
                <span className="ox-ot__groupn">{s.cards.length}</span>
                {active === 'All' && s.cards.length > CARDS_PER_CATEGORY ? (
                  <button
                    type="button"
                    className="ox-ot__linkbtn ox-gal__showall"
                    onClick={() =>
                      setExpanded((cur) => {
                        const next = new Set(cur);
                        if (next.has(s.name)) next.delete(s.name);
                        else next.add(s.name);
                        return next;
                      })
                    }
                  >
                    {expanded.has(s.name) ? 'Show fewer' : `Show all ${s.cards.length}`}
                  </button>
                ) : null}
              </div>
              <div className="ox-gal__grid2">
                {visible.map((card) => (
                  <button
                    key={card.id}
                    type="button"
                    className="ox-gal__tile"
                    aria-label={`${card.name}${card.state.kind === 'in-ours' ? ', in Our templates' : ''}`}
                    onClick={() => setPanelId(card.id)}
                    data-testid={`gallery-card-${card.id}`}
                  >
                    <span className="ox-gal__tilename">{card.name}</span>
                    <span className="ox-gal__tiledesc">{card.description}</span>
                    <span className="ox-gal__tilefoot">
                      <span className="ox-gal__tilecat">{card.category}</span>
                      <span className="ox-ot__spacer" />
                      {card.state.kind === 'in-ours' ? (
                        <span className="ox-gal__inours" data-testid="gallery-in-ours">
                          In Our templates
                        </span>
                      ) : (
                        <span className="ox-gal__view">View</span>
                      )}
                    </span>
                  </button>
                ))}
              </div>
            </section>
          );
        })}
      </div>

      {load.status === 'ready' && cards.length > 0 && shown.length === 0 ? (
        <div className="ox-ot__card ox-ot__empty" data-testid="gallery-nothing-matches">
          <div className="ox-ot__emptytitle">No templates match</div>
          <div className="ox-ot__muted">{tab === 'available' && query === '' ? 'Every Aramo template is already in Our templates.' : 'Try another name or category.'}</div>
          <div className="ox-ot__emptyacts">
            <button type="button" className="ox-btn ox-btn--secondary ox-btn--sm" onClick={reset}>
              Show all templates
            </button>
          </div>
        </div>
      ) : null}

      {canAuthor && load.status === 'ready' ? (
        <p className="ox-tpl__foot">
          Don’t see what you need?{' '}
          <Link className="ox-link" to={`${routes.list}/new`}>
            Create your own template
          </Link>{' '}
          from blank.
        </p>
      ) : null}

      {panelCard !== null ? (
        <GalleryPanel
          card={panelCard}
          canAuthor={canAuthor}
          adoptFn={adoptFn}
          onClose={() => setPanelId(null)}
          previewFn={previewFn}
          studioHref={`${routes.list}/aramo/${encodeURIComponent(panelCard.id)}`}
          ourHref={panelCard.state.kind === 'in-ours' ? routes.detail(panelCard.state.ourTemplateId) : null}
          onAdopted={(templateId) => {
            toast.show(`${panelCard.name} added to Our templates as a draft. Nothing is used until it’s approved.`);
            navigate(routes.detail(templateId));
          }}
        />
      ) : null}
    </div>
  );
}

function GalleryPanel({
  card,
  canAuthor,
  adoptFn,
  onClose,
  previewFn,
  studioHref,
  ourHref,
  onAdopted,
}: {
  readonly card: GalleryCard;
  readonly canAuthor: boolean;
  readonly adoptFn: typeof adoptTemplate;
  readonly onClose: () => void;
  readonly previewFn: typeof previewTemplateDefault;
  /** The Aramo default in the read-only Studio. */
  readonly studioHref: string;
  readonly ourHref: string | null;
  readonly onAdopted: (templateId: string) => void;
}) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const loadPreview = useCallback(() => previewFn(card.id), [previewFn, card.id]);

  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      // Esc closes the dialog on top (confirmation / preview) first, never the panel under it.
      if (e.key === 'Escape' && !confirming && !previewing) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, confirming, previewing]);

  async function adopt() {
    setBusy(true);
    setError('');
    try {
      const { template } = await adoptFn(card.id);
      setConfirming(false);
      onAdopted(template.id);
    } catch (err) {
      setError(safeErrorMessage(err, 'Could not adopt this template.'));
      setBusy(false);
    }
  }

  return (
    <>
      <div className="ox-ot__backdrop" onClick={onClose} aria-hidden="true" />
      <aside role="dialog" aria-modal="true" aria-label={card.name} className="ox-ot__panel ox-ot__panel--gal" data-testid="gallery-panel">
        <div className="ox-ot__panelhead">
          <span className="ox-ot__eyebrow">{card.category}</span>
          <button ref={closeRef} type="button" className="ox-ot__close" aria-label="Close" onClick={onClose}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
        <div className="ox-ot__panelbody">
          <div>
            <h2 className="ox-ot__ptitle">{card.name}</h2>
            <p className="ox-ot__pdesc">{card.description}</p>
          </div>
          <div className="ox-gal__pwell" aria-hidden="true">
            <div className="ox-gal__ppage">
              <span className="ox-gal__logo">
                <span className="ox-gal__logosq" />
                <span className="ox-gal__line ox-gal__line--flex" />
              </span>
              <span className="ox-gal__ppagename">{card.name}</span>
              <span className="ox-gal__pline" />
              <span className="ox-gal__pline" />
              <span className="ox-gal__pline ox-gal__pline--field" style={{ width: '70%' }} />
              <span className="ox-gal__pline" />
              <span className="ox-gal__pline" />
              <span className="ox-gal__pline ox-gal__pline--field" style={{ width: '55%' }} />
              <span className="ox-gal__pline" />
            </div>
          </div>
          <dl className="ox-ot__facts" data-testid="gallery-facts">
            <dt>Aramo version</dt>
            <dd>{card.version !== null ? `v${card.version}` : '—'}</dd>
            <dt>Signed by</dt>
            <dd data-testid="gallery-signers">{card.signerRoles.length > 0 ? card.signerRoles.join(', ') : '—'}</dd>
            <dt>Used in</dt>
            <dd>{card.products.length > 0 ? card.products.map(templateProductLabel).join(' · ') : '—'}</dd>
            <dt>Category</dt>
            <dd>{card.category}</dd>
          </dl>
          <p className="ox-ot__note">{RESPONSIBILITY_SENTENCE}</p>
        </div>
        <div className="ox-ot__panelfoot">
          <button type="button" className="ox-btn ox-btn--secondary" onClick={() => setPreviewing(true)} aria-label={`Preview ${card.name} with sample data`} data-testid="gallery-preview">
            Preview with sample data
          </button>
          <span className="ox-ot__spacer" />
          {ourHref !== null ? (
            <Link className="ox-btn ox-btn--primary" to={ourHref} data-testid="gallery-open-ours">
              Open in Our templates
            </Link>
          ) : canAuthor ? (
            <button
              type="button"
              className="ox-btn ox-btn--primary"
              onClick={() => {
                setError('');
                setConfirming(true);
              }}
              data-testid="gallery-adopt"
            >
              Adopt
            </button>
          ) : null}
        </div>
      </aside>
      <OrgModal
        open={confirming}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirming(false);
        }}
        title={`Adopt ${card.name}?`}
        subtitle="This creates a draft in Our templates. Nothing is used until it’s approved."
        testId="gallery-adopt-modal"
        footer={
          <>
            <button type="button" className="ox-btn ox-btn--secondary" onClick={() => setConfirming(false)} disabled={busy}>
              Cancel
            </button>
            <button type="button" className="ox-btn ox-btn--primary" onClick={() => void adopt()} disabled={busy} data-testid="gallery-adopt-confirm">
              Adopt
            </button>
          </>
        }
      >
        <p className="ox-tpl__modaltext">{RESPONSIBILITY_SENTENCE}</p>
        {error !== '' ? (
          <p className="ox-error" role="alert">
            {error}
          </p>
        ) : null}
      </OrgModal>
      {previewing ? (
        <SamplePreviewDialog
          name={card.name}
          versionLabel={card.version !== null ? `Aramo v${card.version}` : 'Aramo default'}
          templateId={card.id}
          load={loadPreview}
          signatureRoles={card.signerRoles.map((label) => ({ role_key: label, label }))}
          actions={
            <Link className="ox-btn ox-btn--secondary" to={studioHref} data-testid="sample-preview-studio">
              Open in Template Studio
            </Link>
          }
          onClose={() => setPreviewing(false)}
        />
      ) : null}
    </>
  );
}

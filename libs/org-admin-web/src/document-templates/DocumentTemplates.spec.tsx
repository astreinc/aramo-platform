import { ToastProvider, type Session } from '@aramo/fe-foundation';
import type {
  TemplateDefaultPreview,
  TemplateLibraryItem,
  TemplateLibraryView,
  TemplateSelectionView,
  TemplateVersionView,
  TenantFixedForm,
} from '@aramo/document-templates-web';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { OrgAdminRoutes } from '../OrgAdminRoutes';

import { AramoDefaultStudio, actionFor } from './AramoDefaultStudio';
import { CreateOwnTemplate } from './CreateOwnTemplate';
import { fetchTemplateNotices, noticeMessage, parseNotices } from './notices-api';
import { LEGACY_BANNER_TEXT, OurTemplatesPage, TEAM_MEMBER } from './OurTemplatesPage';
import { CARDS_PER_CATEGORY, RESPONSIBILITY_SENTENCE, TemplateGalleryPage } from './TemplateGalleryPage';
import {
  buildGalleryCards,
  buildTemplateCardRows,
  categoryCounts,
  galleryCategories,
  galleryProducts,
  groupByDocumentType,
  productCounts,
  sortRows,
} from './templates-view';

// TEMPLATES-UX-1 (Directive v1.0 LOCKED 9a3efd9b; §5 tests) — Our templates (Create template
// menu, Needs your attention, tabs / search / Sort / Filters, one card per document type, one
// status + one action per row, the details side panel, Aramo forms, empty states) and the
// Template gallery (tabs, chips, category sections, the side panel with Adopt through the
// responsibility confirmation). Kept: the Aramo default in the read-only Studio
// (TEMPLATE-STUDIO-1 S-2), the withdrawal notices client and the org_access routing.

const RTR = 'd0c50005-0000-7000-8000-000000000001';
function makeSession(scopes: readonly string[], sub = 'user-1'): Session {
  return { sub, consumer_type: 'org', tenant_id: 'tenant-abc', scopes: [...scopes], iat: 0, exp: 0 };
}
const ADMIN = makeSession(['auth:session:read', 'tenant:admin:profile', 'document_template:read', 'document_template:manage']);
const READER = makeSession(['auth:session:read', 'document_template:read']);
// ORG-UX-1 §4.1 — an author (account manager, recruiting manager, lead recruiter): adopt /
// create / edit, never approve.
const AUTHOR = makeSession(['auth:session:read', 'document_template:read', 'document_template:author']);

function item(over: Partial<TemplateLibraryItem>): TemplateLibraryItem {
  return {
    id: 'x', owner_scope: 'TENANT', document_type_id: RTR, name: 'T', description: null, template_kind: 'GENERATED',
    status: 'ACTIVE', client_id: null, current_version_id: 'v', current_version_number: 1,
    updated_at: '2026-10-01T10:00:00.000Z', products: null, withdraw_effective_at: null, configurable: true, ...over,
  };
}
const DEFAULT = item({
  id: 'def-rtr', owner_scope: 'PLATFORM', name: 'Aramo Right to Represent', products: ['ats', 'sign'], current_version_number: 3,
  updated_at: '2026-10-15T10:00:00.000Z', signer_roles: ['Talent', 'Recruiter'],
});
// TEMPLATE-PRODUCT-1 §6.1 — a tenant template carries its own (inherited) tags.
const OWN = item({ id: 'own-rtr', name: 'Our RTR', current_version_number: 2, products: ['ats', 'sign'], updated_at: '2026-10-09T10:00:00.000Z' });
const OWN_DRAFT = item({
  id: 'own-draft', name: 'Draft RTR', status: 'DRAFT', current_version_id: null, current_version_number: null,
  draft: { version_number: 1, created_by: 'user-1', created_at: '2026-12-15T10:00:00.000Z' },
});
const NOTICE = {
  template_id: 'def-rtr',
  name: 'Aramo Right to Represent',
  document_type_id: RTR,
  products: ['ATS'],
  withdraw_notice_at: '2026-10-21T00:00:00.000Z',
  withdraw_effective_at: '2026-10-28T00:00:00.000Z',
  status: 'PENDING' as const,
  selected_for_client_ids: [],
  relies_on_default: true,
  has_own_template: false,
};
const LIBRARY: TemplateLibraryView = {
  items: [DEFAULT, OWN, OWN_DRAFT],
  document_types: [
    { id: RTR, key: 'RIGHT_TO_REPRESENT', name: 'Right to Represent', configurable: true },
    { id: 'offer', key: 'OFFER_LETTER', name: 'Offer Letter', configurable: false },
  ],
};
function selection(over: Partial<TemplateSelectionView>): TemplateSelectionView {
  return { id: 's', tenant_id: 'tenant-abc', document_type_id: RTR, client_id: null, template_id: OWN.id, selected_by: 'u', selected_at: '2026-10-16T00:00:00.000Z', ...over };
}

// §2.3 — the Astre shape: two approved Right to Represent templates, one selected.
const MASTER = {
  template_id: 'def-rtr', name: 'Aramo Right to Represent', current_version_id: 'pv3', current_version_number: 3,
  current_version_activated_at: '2026-12-12T09:00:00.000Z', based_on_version_number: 3, newer_available: false, withdrawn: null, kept: false,
};
const ADOPTED = item({ id: 'rtr-adopted', name: 'Standard Right to Represent', current_version_number: 3, products: ['ats', 'sign'], updated_at: '2026-12-16T10:00:00.000Z', master: MASTER });
const OURS_V2 = item({ id: 'rtr-ours', name: 'Standard Right to Represent', current_version_number: 2, products: ['ats', 'sign'], updated_at: '2026-10-16T10:00:00.000Z', master: null });
const ASTRE: TemplateLibraryView = { items: [DEFAULT, ADOPTED, OURS_V2], document_types: LIBRARY.document_types };
const ASTRE_SELECTED = [selection({ template_id: 'rtr-adopted' })];

function Where() {
  const l = useLocation();
  return <p data-testid="where">{l.pathname}</p>;
}

function okJson(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
// OrgPageHeader reads /v1/me for the organization name.
function stubMe() {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith('/v1/me')) return okJson({ user: { display_name: 'Olive', email: 'o@acme.test' }, roles: [], tenant: { display_name: 'Acme', status: 'ACTIVE' } });
    return okJson({});
  });
}

function vers(id: string, templateId: string, n: number, status: TemplateVersionView['status'], activatedAt: string | null): TemplateVersionView {
  return {
    id, tenant_id: 'tenant-abc', template_id: templateId, version_number: n, status, render_schema_version: 'rtr-html-v1', field_schema: {},
    binding_schema: null, created_by: 'u-author', created_at: '2026-10-01T00:00:00.000Z', activated_at: activatedAt,
    activated_by: activatedAt === null ? null : 'u-approver', retired_at: null, content_fingerprint: null, previewed_fingerprint: null,
  };
}

const FORM: TenantFixedForm = {
  id: 'form-w9', name: 'Form W-9', description: null, document_type: { id: 'dt-w9', key: 'W9', name: 'W-9', category: 'Tax' }, products: ['sign'],
  version_id: 'fv1', version_number: 1, updated_at: '2026-11-01T00:00:00.000Z', withdraw_effective_at: null, page_count: 6, hidden: false,
};

const NO_OWN: TemplateLibraryView = { ...LIBRARY, items: [DEFAULT] };

function renderGallery(props: Partial<Parameters<typeof TemplateGalleryPage>[0]> = {}) {
  stubMe();
  const fns = {
    session: AUTHOR,
    libraryFn: vi.fn().mockResolvedValue(NO_OWN),
    adoptFn: vi.fn().mockResolvedValue({ template: { id: 'new-own' }, version: { id: 'nv1' } }),
    ...props,
  };
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={['/org/document-templates/gallery']}>
        <Routes>
          <Route path="/org/document-templates/gallery" element={<TemplateGalleryPage {...fns} />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>,
  );
  return fns;
}

function renderOurs(props: Partial<Parameters<typeof OurTemplatesPage>[0]> = {}) {
  stubMe();
  const fns = {
    session: ADMIN,
    libraryFn: vi.fn().mockResolvedValue(LIBRARY),
    selectionsFn: vi.fn().mockResolvedValue([]),
    versionsFn: vi.fn().mockImplementation((id: string) =>
      Promise.resolve(
        id === 'own-rtr'
          ? [vers('ov1', 'own-rtr', 1, 'RETIRED', '2026-09-01T10:00:00.000Z'), { ...vers('v', 'own-rtr', 2, 'ACTIVE', '2026-10-09T10:00:00.000Z') }]
          : [vers('dv1', id, 1, 'DRAFT', null)],
      ),
    ),
    namesFn: vi.fn().mockResolvedValue({ 'u-approver': 'Purush P.' }),
    noticesFn: vi.fn().mockResolvedValue([]),
    formsFn: vi.fn().mockResolvedValue([]),
    setHiddenFn: vi.fn(),
    selectFn: vi.fn().mockResolvedValue(selection({})),
    draftFromMasterFn: vi.fn(),
    keepFn: vi.fn().mockResolvedValue({}),
    ...props,
  };
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={['/org/document-templates']}>
        <Routes>
          <Route path="/org/document-templates" element={<OurTemplatesPage {...fns} />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>,
  );
  return fns;
}

afterEach(() => {
  vi.restoreAllMocks();
});

// Library fixtures beyond RTR: an Aramo default of a future publishable type, a tenant item
// of another type, a default whose type is not template-driven, and an unmapped type.
const OFFER = 'dt-offer';
const NDA = 'dt-nda';
const ODD = 'dt-odd';
const WIDE: TemplateLibraryView = {
  items: [
    DEFAULT,
    item({ id: 'def-offer', owner_scope: 'PLATFORM', document_type_id: OFFER, name: 'Aramo Offer letter', description: null }),
    item({ id: 'def-nda', owner_scope: 'PLATFORM', document_type_id: NDA, name: 'Aramo Client NDA', configurable: false }),
    item({ id: 'def-odd', owner_scope: 'PLATFORM', document_type_id: ODD, name: 'Aramo Other', description: 'Custom copy.' }),
    item({ id: 'own-offer', document_type_id: OFFER, name: 'Our offer' }),
  ],
  document_types: [
    { id: RTR, key: 'RIGHT_TO_REPRESENT', name: 'Right to Represent', configurable: true },
    { id: OFFER, key: 'OFFER_LETTER', name: 'Offer Letter', configurable: true },
    { id: NDA, key: 'CLIENT_NDA', name: 'Client NDA', configurable: false },
    { id: ODD, key: 'SOMETHING_NEW', name: 'Something new', configurable: true },
  ],
};

const cardNames = () => screen.queryAllByTestId(/^gallery-card-/).map((c) => c.querySelector('.ox-gal__tilename')?.textContent);

describe('Template gallery (TEMPLATES-UX-1 R-8; backend-driven, TEMPLATE-STUDIO-1 S-2)', () => {
  it('header carries the intro and the responsibility sentence (D-6)', async () => {
    renderGallery();
    expect(screen.getByRole('heading', { level: 1, name: 'Template gallery' })).toBeInTheDocument();
    expect(screen.getByText(/Ready-made templates from Aramo\. Adopting one adds a draft to Our templates/)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(RESPONSIBILITY_SENTENCE.replace(/\./g, '\\.')))).toBeInTheDocument();
    await screen.findByTestId('gallery-card-def-rtr');
  });

  it('one card per published Aramo default from the library; tenant templates are not cards; no Coming soon (D-7)', async () => {
    renderGallery({ libraryFn: vi.fn().mockResolvedValue(LIBRARY) });
    const rtr = await screen.findByTestId('gallery-card-def-rtr');
    expect(cardNames()).toEqual(['Aramo Right to Represent']);
    // description null → the document-type fallback copy; category from the type key.
    expect(rtr).toHaveTextContent('Authorizes your firm to submit the talent to one client for one requisition, with the agreed pay rate.');
    expect(rtr).toHaveTextContent('Recruiting');
    expect(screen.queryByText(/Coming soon|Not configurable yet/)).toBeNull();
  });

  it('buildGalleryCards: PLATFORM + template-driven only; description falls back by type; unmapped → Other; in-ours vs adoptable; D-5 facts', () => {
    const cards = buildGalleryCards(WIDE);
    expect(cards.map((c) => [c.id, c.name, c.category, c.state.kind])).toEqual([
      ['def-rtr', 'Aramo Right to Represent', 'Recruiting', 'adoptable'],
      ['def-offer', 'Aramo Offer letter', 'Hiring', 'in-ours'],
      ['def-odd', 'Aramo Other', 'Other', 'adoptable'],
    ]);
    expect(cards[0]).toMatchObject({ version: 3, signerRoles: ['Talent', 'Recruiter'] });
    expect(cards[1]).toMatchObject({ state: { kind: 'in-ours', ourTemplateId: 'own-offer' }, signerRoles: [] });
    expect(cards[1]?.description).toBe('Confirms the role, start date, pay and terms offered to a talent before they start.');
    expect(cards[2]?.description).toBe('Custom copy.');
    expect(categoryCounts(cards)).toEqual({ All: 3, Recruiting: 1, Hiring: 1, Other: 1 });
    expect(galleryCategories(cards)).toEqual(['Recruiting', 'Hiring', 'Other']);
    expect(buildGalleryCards({ items: [OWN, OWN_DRAFT], document_types: LIBRARY.document_types })).toEqual([]);
  });

  it('tabs: Available (the default when something is adoptable) · In Our templates · All, with counts', async () => {
    renderGallery({ libraryFn: vi.fn().mockResolvedValue(WIDE) });
    await screen.findByTestId('gallery-card-def-rtr');
    expect(screen.getByTestId('gallery-tab-available')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('gallery-tab-available')).toHaveTextContent('Available 2');
    expect(screen.getByTestId('gallery-tab-ours')).toHaveTextContent('In Our templates 1');
    expect(cardNames()).toEqual(['Aramo Right to Represent', 'Aramo Other']);
    fireEvent.click(screen.getByTestId('gallery-tab-ours'));
    expect(cardNames()).toEqual(['Aramo Offer letter']);
    fireEvent.click(screen.getByTestId('gallery-tab-all'));
    expect(cardNames()).toHaveLength(3);
  });

  it('everything already adopted: starts on All', async () => {
    renderGallery({ libraryFn: vi.fn().mockResolvedValue(LIBRARY) });
    await screen.findByTestId('gallery-card-def-rtr');
    expect(screen.getByTestId('gallery-tab-all')).toHaveAttribute('aria-selected', 'true');
  });

  // TEMPLATE-PRODUCT-1 D25 — the category is the document type's `category` (data from
  // document_types[].category); the key map is only the fallback when it is null / blank.
  const DATA: TemplateLibraryView = {
    ...WIDE,
    document_types: [
      { id: RTR, key: 'RIGHT_TO_REPRESENT', name: 'Right to Represent', configurable: true, products: ['ats', 'sign'], category: 'Recruiting' },
      { id: OFFER, key: 'OFFER_LETTER', name: 'Offer Letter', configurable: true, products: ['ats'], category: 'Employment' },
      { id: NDA, key: 'CLIENT_NDA', name: 'Client NDA', configurable: false, products: ['ats'], category: 'Legal' },
      { id: ODD, key: 'SOMETHING_NEW', name: 'Something new', configurable: true, products: ['sign'], category: 'Real estate' },
    ],
  };

  it('D25 — buildGalleryCards takes the category from the document type; null / blank falls back to the key map, then Other', () => {
    expect(buildGalleryCards(DATA).map((c) => [c.id, c.category])).toEqual([
      ['def-rtr', 'Recruiting'],
      ['def-offer', 'Employment'],
      ['def-odd', 'Real estate'],
    ]);
    const blank: TemplateLibraryView = {
      ...DATA,
      document_types: DATA.document_types.map((t) => (t.id === OFFER ? { ...t, category: '  ' } : t.id === ODD ? { ...t, category: null } : t)),
    };
    expect(buildGalleryCards(blank).map((c) => [c.id, c.category])).toEqual([
      ['def-rtr', 'Recruiting'],
      ['def-offer', 'Hiring'],
      ['def-odd', 'Other'],
    ]);
  });

  it('D25 — a chip per distinct category present (plus All): preferred order, then alphabetical, Other last', () => {
    const cards = [{ category: 'Real estate' }, { category: 'Other' }, { category: 'Employment' }, { category: 'Recruiting' }, { category: 'Employment' }];
    expect(galleryCategories(cards)).toEqual(['Recruiting', 'Employment', 'Real estate', 'Other']);
    expect(categoryCounts(cards)).toEqual({ All: 5, 'Real estate': 1, Other: 1, Employment: 2, Recruiting: 1 });
  });

  it('category chips come from the shown cards and filter; cards are grouped in category sections', async () => {
    renderGallery({ libraryFn: vi.fn().mockResolvedValue(DATA) });
    await screen.findByTestId('gallery-card-def-rtr');
    fireEvent.click(screen.getByTestId('gallery-tab-all'));
    const bar = screen.getByRole('toolbar', { name: 'Filter by category' });
    expect(within(bar).getAllByRole('button').map((c) => c.textContent)).toEqual(['All3', 'Recruiting1', 'Employment1', 'Real estate1']);
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual(['Recruiting', 'Employment', 'Real estate']);
    fireEvent.click(screen.getByTestId('gallery-chip-Real estate'));
    expect(cardNames()).toEqual(['Aramo Other']);
    fireEvent.click(screen.getByTestId('gallery-chip-All'));
    expect(cardNames()).toHaveLength(3);
  });

  it(`"Show all n" past ${CARDS_PER_CATEGORY} cards in a category`, async () => {
    const many = Array.from({ length: CARDS_PER_CATEGORY + 2 }, (_, i) => item({ id: `d${i}`, owner_scope: 'PLATFORM', document_type_id: `t${i}`, name: `Doc ${i}` }));
    const types = many.map((m) => ({ id: m.document_type_id, key: `K${m.id}`, name: m.name, configurable: true, category: 'Legal' }));
    renderGallery({ libraryFn: vi.fn().mockResolvedValue({ items: many, document_types: types }) });
    await screen.findByTestId('gallery-card-d0');
    expect(cardNames()).toHaveLength(CARDS_PER_CATEGORY);
    fireEvent.click(screen.getByRole('button', { name: `Show all ${CARDS_PER_CATEGORY + 2}` }));
    expect(cardNames()).toHaveLength(CARDS_PER_CATEGORY + 2);
  });

  it('search filters the cards; nothing matches → Show all templates', async () => {
    renderGallery({ libraryFn: vi.fn().mockResolvedValue(WIDE) });
    await screen.findByTestId('gallery-card-def-rtr');
    fireEvent.change(screen.getByTestId('gallery-search'), { target: { value: 'other' } });
    expect(cardNames()).toEqual(['Aramo Other']);
    fireEvent.change(screen.getByTestId('gallery-search'), { target: { value: 'zzz' } });
    expect(await screen.findByTestId('gallery-nothing-matches')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show all templates' }));
    expect(cardNames()).toHaveLength(3);
  });

  it('a card opens the side panel: Aramo version, who signs it, apps, category, the responsibility sentence (D-5, D-6)', async () => {
    renderGallery();
    fireEvent.click(await screen.findByTestId('gallery-card-def-rtr'));
    const panel = await screen.findByTestId('gallery-panel');
    expect(within(panel).getByRole('heading', { level: 2, name: 'Aramo Right to Represent' })).toBeInTheDocument();
    const facts = within(panel).getByTestId('gallery-facts');
    expect(facts).toHaveTextContent('Aramo versionv3');
    expect(within(panel).getByTestId('gallery-signers')).toHaveTextContent('Talent, Recruiter');
    expect(facts).toHaveTextContent('ATS · Sign');
    expect(panel).toHaveTextContent(RESPONSIBILITY_SENTENCE);
    // D-5 — no date added, recommended order, page count or first-page image.
    expect(panel).not.toHaveTextContent(/NEW|Recommended|pages/);
    fireEvent.click(within(panel).getByRole('button', { name: 'Close' }));
    expect(screen.queryByTestId('gallery-panel')).toBeNull();
  });

  const SAMPLE = {
    title: 'Right to Represent',
    html: '<p>Hello <span data-sample="talent.full_name">Jordan Lee</span></p>',
    sample_values: [{ key: 'talent.full_name', label: 'Talent full name', value: 'Jordan Lee' }],
    logo: null,
  };

  it('Preview with sample data opens the server sample render in place (PO 2026-12-17); Close returns to the panel', async () => {
    const previewFn = vi.fn().mockResolvedValue({ ...SAMPLE, template_id: 'def-rtr', version_id: 'pv3', version_number: 3, updated_at: '2026-10-01T00:00:00.000Z', letterhead: { organization_name: 'Acme', logo_available: false } });
    renderGallery({ previewFn });
    fireEvent.click(await screen.findByTestId('gallery-card-def-rtr'));
    fireEvent.click(within(await screen.findByTestId('gallery-panel')).getByTestId('gallery-preview'));
    const dlg = await screen.findByTestId('sample-preview');
    expect(previewFn).toHaveBeenCalledWith('def-rtr');
    expect(dlg).toHaveTextContent('Aramo v3');
    expect(dlg).toHaveTextContent('Sample data only. Nothing is sent and no document is created.');
    expect(await within(dlg).findAllByText('Jordan Lee')).not.toHaveLength(0);
    // The read-only Studio stays one click away (unchanged route).
    expect(within(dlg).getByTestId('sample-preview-studio')).toHaveAttribute('href', '/org/document-templates/aramo/def-rtr');
    fireEvent.click(within(dlg).getByTestId('sample-preview-close'));
    await waitFor(() => expect(screen.queryByTestId('sample-preview')).toBeNull());
    expect(screen.getByTestId('gallery-panel')).toBeInTheDocument();
  });

  it('a sample preview refusal shows as an alert inside the preview', async () => {
    renderGallery({ previewFn: vi.fn().mockRejectedValue(new Error('nope')) });
    fireEvent.click(await screen.findByTestId('gallery-card-def-rtr'));
    fireEvent.click(within(await screen.findByTestId('gallery-panel')).getByTestId('gallery-preview'));
    expect(await within(await screen.findByTestId('sample-preview')).findByRole('alert')).toBeInTheDocument();
  });

  it('Adopt from the panel always goes through the confirmation with the responsibility sentence → POST /adopt → the new draft', async () => {
    const { adoptFn } = renderGallery();
    fireEvent.click(await screen.findByTestId('gallery-card-def-rtr'));
    fireEvent.click(within(await screen.findByTestId('gallery-panel')).getByTestId('gallery-adopt'));
    expect(adoptFn).not.toHaveBeenCalled();
    const modal = await screen.findByTestId('gallery-adopt-modal');
    expect(modal).toHaveTextContent('Adopt Aramo Right to Represent?');
    expect(modal).toHaveTextContent(RESPONSIBILITY_SENTENCE);
    fireEvent.click(within(modal).getByTestId('gallery-adopt-confirm'));
    await waitFor(() => expect(adoptFn).toHaveBeenCalledWith('def-rtr'));
    expect(await screen.findByTestId('where')).toHaveTextContent('/org/document-templates/new-own');
  });

  it('an adopt refusal stays in the dialog as an alert', async () => {
    renderGallery({ adoptFn: vi.fn().mockRejectedValue(new Error('nope')) });
    fireEvent.click(await screen.findByTestId('gallery-card-def-rtr'));
    fireEvent.click(within(await screen.findByTestId('gallery-panel')).getByTestId('gallery-adopt'));
    fireEvent.click(within(await screen.findByTestId('gallery-adopt-modal')).getByTestId('gallery-adopt-confirm'));
    expect(await within(screen.getByTestId('gallery-adopt-modal')).findByRole('alert')).toBeInTheDocument();
  });

  it('a read-only session previews but is never offered Adopt', async () => {
    renderGallery({ session: READER });
    fireEvent.click(await screen.findByTestId('gallery-card-def-rtr'));
    const panel = await screen.findByTestId('gallery-panel');
    expect(within(panel).queryByTestId('gallery-adopt')).toBeNull();
    expect(within(panel).getByTestId('gallery-preview')).toBeInTheDocument();
    expect(screen.queryByText(/Create your own template/)).toBeNull();
  });

  it('in Our templates: the card says so; the panel opens the organization’s template', async () => {
    renderGallery({ libraryFn: vi.fn().mockResolvedValue(LIBRARY) });
    const rtr = await screen.findByTestId('gallery-card-def-rtr');
    expect(within(rtr).getByTestId('gallery-in-ours')).toHaveTextContent('In Our templates');
    fireEvent.click(rtr);
    const panel = await screen.findByTestId('gallery-panel');
    expect(within(panel).queryByTestId('gallery-adopt')).toBeNull();
    fireEvent.click(within(panel).getByTestId('gallery-open-ours'));
    expect(screen.getByTestId('where')).toHaveTextContent('/org/document-templates/own-rtr');
  });

  it('authors can go on to create their own from blank', async () => {
    renderGallery();
    await screen.findByTestId('gallery-card-def-rtr');
    fireEvent.click(screen.getByRole('link', { name: 'Create your own template' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/org/document-templates/new');
  });

  it('no published defaults: an empty state, no chips', async () => {
    renderGallery({ libraryFn: vi.fn().mockResolvedValue({ items: [OWN], document_types: LIBRARY.document_types }) });
    expect(await screen.findByTestId('gallery-empty')).toHaveTextContent('No Aramo templates are published yet.');
    expect(screen.queryByRole('toolbar')).toBeNull();
    expect(cardNames()).toEqual([]);
  });

  it('a library read failure shows an alert with Try again', async () => {
    const libraryFn = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(NO_OWN);
    renderGallery({ libraryFn });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('gallery-card-def-rtr')).toBeInTheDocument();
  });

  // TEMPLATE-PRODUCT-1 §6.4 — product chips (All · ATS · Sign) for the entitled products only.
  const TAGGED: TemplateLibraryView = {
    ...WIDE,
    items: [
      item({ id: 'def-rtr', owner_scope: 'PLATFORM', name: 'Aramo Right to Represent', products: ['ats', 'sign'] }),
      item({ id: 'def-offer', owner_scope: 'PLATFORM', document_type_id: OFFER, name: 'Aramo Offer letter', products: ['ats'] }),
      item({ id: 'def-odd', owner_scope: 'PLATFORM', document_type_id: ODD, name: 'Aramo Other', description: 'Custom copy.', products: ['sign'] }),
    ],
    entitled_products: ['ats', 'sign'],
  };

  it('product chips: All apps · ATS · Sign with counts; a chip filters the cards and the category counts', async () => {
    renderGallery({ libraryFn: vi.fn().mockResolvedValue(TAGGED) });
    await screen.findByTestId('gallery-card-def-rtr');
    const bar = screen.getByRole('toolbar', { name: 'Filter by product' });
    expect(within(bar).getAllByRole('button').map((c) => c.textContent)).toEqual(['All apps3', 'ATS2', 'Sign2']);
    fireEvent.click(screen.getByTestId('gallery-product-chip-sign'));
    expect(cardNames()).toEqual(['Aramo Right to Represent', 'Aramo Other']);
    const cats = screen.getByRole('toolbar', { name: 'Filter by category' });
    expect(within(cats).getAllByRole('button').map((c) => c.textContent)).toEqual(['All2', 'Recruiting1', 'Other1']);
    fireEvent.click(screen.getByTestId('gallery-product-chip-All'));
    expect(cardNames()).toHaveLength(3);
  });

  it('product chips only for the entitled products', async () => {
    renderGallery({ libraryFn: vi.fn().mockResolvedValue({ ...TAGGED, entitled_products: ['sign'] }) });
    await screen.findByTestId('gallery-card-def-rtr');
    const bar = screen.getByRole('toolbar', { name: 'Filter by product' });
    expect(within(bar).getAllByRole('button').map((c) => c.textContent)).toEqual(['All apps3', 'Sign2']);
    expect(screen.queryByTestId('gallery-product-chip-ats')).toBeNull();
  });

  it('galleryProducts / productCounts', () => {
    expect(galleryProducts(TAGGED)).toEqual(['ats', 'sign']);
    expect(galleryProducts({ ...TAGGED, entitled_products: [] })).toEqual([]);
    expect(galleryProducts({ items: [], document_types: [] })).toEqual(['ats', 'sign']);
    expect(productCounts(buildGalleryCards(TAGGED), ['ats', 'sign'])).toEqual({ All: 3, ats: 2, sign: 2 });
  });
});

describe('Aramo default in the Studio — read only + Adopt (TEMPLATE-STUDIO-1 S-2)', () => {
  const PREVIEW: TemplateDefaultPreview = {
    title: 'Right to Represent',
    blocks: [],
    html: '<p>Represented by <span data-sample="organization.name">Acme Staffing</span></p>',
    sample_values: [{ key: 'organization.name', label: 'Organization name', value: 'Acme Staffing' }],
    template_id: 'def-rtr',
    version_id: 'v3',
    version_number: 3,
    updated_at: '2026-10-15T10:00:00.000Z',
    letterhead: { organization_name: 'Acme Staffing', logo_available: true },
  };

  function renderStudio(over: Partial<Parameters<typeof AramoDefaultStudio>[0]> = {}) {
    stubMe();
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 });
    const fns = {
      session: AUTHOR,
      templateId: 'def-rtr',
      libraryFn: vi.fn().mockResolvedValue(NO_OWN),
      previewFn: vi.fn().mockResolvedValue(PREVIEW),
      adoptFn: vi.fn().mockResolvedValue({ template: { id: 'adopted-1' }, version: { id: 'v1' } }),
      ...over,
    };
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={['/org/document-templates/aramo/def-rtr']}>
          <Routes>
            <Route path="/org/document-templates/aramo/:templateId" element={<AramoDefaultStudio {...fns} />} />
            <Route path="*" element={<Where />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );
    return fns;
  }

  it('opens read only in Preview with the organization’s branding; no edit, approve, Versions, Compare or Checks', async () => {
    const fns = renderStudio();
    const pages = await screen.findByRole('region', { name: 'Preview pages' });
    await waitFor(() => expect(pages).toHaveTextContent('Represented by Acme Staffing'));
    expect(fns.previewFn).toHaveBeenCalledWith('def-rtr');
    // Acceptance §11 item 3: never editable, so no Edit | Preview toggle, readiness pill or Checks tab.
    expect(screen.queryByRole('group', { name: 'Mode' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^(Edit|Preview)$/ })).toBeNull();
    expect(screen.queryByTitle('Publishing checks')).toBeNull();
    expect(screen.queryByRole('tab', { name: /Checks/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Save|Approve|Publish|Compare|Discard/ })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Versions' })).toBeNull();
  });

  it('an author adopts: the confirmation carries the responsibility sentence → POST /adopt → toast → the new template', async () => {
    const fns = renderStudio();
    fireEvent.click(await screen.findByTestId('studio-adopt'));
    const modal = await screen.findByTestId('gallery-adopt-modal');
    expect(modal).toHaveTextContent('Adopt Aramo Right to Represent?');
    expect(modal).toHaveTextContent(RESPONSIBILITY_SENTENCE);
    expect(modal).toHaveTextContent('Nothing is used until it’s approved.');
    fireEvent.click(within(modal).getByTestId('gallery-adopt-confirm'));
    await waitFor(() => expect(fns.adoptFn).toHaveBeenCalledWith('def-rtr'));
    expect(await screen.findByTestId('where')).toHaveTextContent('/org/document-templates/adopted-1');
    expect(screen.getByTestId('where').textContent).toBe('/org/document-templates/adopted-1');
    expect(screen.getByText('Aramo Right to Represent added to Our templates as a draft. Nothing is used until it’s approved.')).toBeInTheDocument();
  });

  it('an adopt refusal stays in the dialog as an alert', async () => {
    renderStudio({ adoptFn: vi.fn().mockRejectedValue(new Error('nope')) });
    fireEvent.click(await screen.findByTestId('studio-adopt'));
    fireEvent.click(await screen.findByTestId('gallery-adopt-confirm'));
    expect(await within(screen.getByTestId('gallery-adopt-modal')).findByRole('alert')).toBeInTheDocument();
  });

  it('a manage holder (owner/admin) is offered Adopt too', async () => {
    renderStudio({ session: ADMIN });
    expect(await screen.findByTestId('studio-adopt')).toBeInTheDocument();
  });

  it('a read-only session previews but is never offered Adopt', async () => {
    renderStudio({ session: READER });
    const pages = await screen.findByRole('region', { name: 'Preview pages' });
    await waitFor(() => expect(pages).toHaveTextContent('Acme Staffing'));
    expect(screen.queryByTestId('studio-adopt')).toBeNull();
    expect(screen.queryByTestId('studio-in-ours')).toBeNull();
  });

  it('when the organization already has a template of the type: "In Our templates" link, no Adopt', async () => {
    renderStudio({ libraryFn: vi.fn().mockResolvedValue(LIBRARY) });
    const link = await screen.findByTestId('studio-in-ours');
    expect(link).toHaveAttribute('href', '/org/document-templates/own-rtr');
    expect(screen.queryByTestId('studio-adopt')).toBeNull();
  });

  it('actionFor: adopt / in-ours / none', () => {
    expect(actionFor(null, 'def-rtr', true)).toEqual({ kind: 'none' });
    expect(actionFor(NO_OWN, 'def-rtr', true)).toEqual({ kind: 'adopt', name: 'Aramo Right to Represent' });
    expect(actionFor(NO_OWN, 'def-rtr', false)).toEqual({ kind: 'none' });
    expect(actionFor(LIBRARY, 'def-rtr', true)).toEqual({ kind: 'in-ours', ourTemplateId: 'own-rtr' });
    expect(actionFor(LIBRARY, 'own-rtr', true)).toEqual({ kind: 'none' });
  });
});


describe('Our templates — rows, in use and Use this one (TEMPLATES-UX-1 R-1..R-4, D-1)', () => {
  it('buildTemplateCardRows: In use = the selection; another approved template = Approved · not in use; draft-only = Draft vN', () => {
    const rows = buildTemplateCardRows({ ...ASTRE, items: [...ASTRE.items, OWN_DRAFT] }, ASTRE_SELECTED);
    expect(rows.map((r) => [r.id, r.source, r.status, r.signCanStillChoose])).toEqual([
      ['rtr-adopted', 'aramo', { kind: 'in-use' }, false],
      ['rtr-ours', 'ours', { kind: 'approved' }, true],
      ['own-draft', 'ours', { kind: 'draft', version: 1 }, false],
    ]);
    expect(buildTemplateCardRows({ ...LIBRARY, items: [item({ id: 'z', current_version_id: null, current_version_number: null })] }, [])[0]?.status).toEqual({ kind: 'not-active' });
  });

  it('sort: needs attention first, then in use, then A–Z; one card per document type', () => {
    const rows = buildTemplateCardRows({ ...ASTRE, items: [...ASTRE.items, OWN_DRAFT] }, ASTRE_SELECTED);
    expect(sortRows(rows, 'attention').map((r) => r.id)).toEqual(['own-draft', 'rtr-adopted', 'rtr-ours']);
    expect(sortRows(rows, 'recent').map((r) => r.id)).toEqual(['rtr-adopted', 'own-draft', 'rtr-ours']);
    expect(groupByDocumentType(rows, 'az').map((g) => [g.name, g.rows.length])).toEqual([['Right to Represent', 3]]);
  });

  it('the Astre case: two "Standard Right to Represent" rows, told apart by source and in-use status', async () => {
    renderOurs({ libraryFn: vi.fn().mockResolvedValue(ASTRE), selectionsFn: vi.fn().mockResolvedValue(ASTRE_SELECTED) });
    expect(await screen.findByTestId('our-template-status-rtr-adopted')).toHaveTextContent('In use');
    expect(screen.getByTestId('our-template-status-rtr-ours')).toHaveTextContent('Approved · not in use');
    expect(screen.getByTestId('our-template-meta-rtr-adopted')).toHaveTextContent('From Aramo · v3 · approved Dec 16, 2026');
    expect(screen.getByTestId('our-template-meta-rtr-ours')).toHaveTextContent('Our own · v2 · approved Oct 16, 2026');
    expect(within(screen.getByTestId('ot-group-' + RTR)).getByText('Right to Represent')).toBeInTheDocument();
    expect(screen.queryByText('Active')).toBeNull();
  });

  it('R-4 — the list never reads versions; opening the panel reads that template’s versions once', async () => {
    const fns = renderOurs();
    await screen.findByTestId('our-template-own-rtr');
    expect(fns.versionsFn).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open details for Our RTR' }));
    const panel = await screen.findByTestId('ot-panel');
    await waitFor(() => expect(fns.versionsFn).toHaveBeenCalledWith('own-rtr'));
    expect(fns.versionsFn).toHaveBeenCalledTimes(1);
    // R-7 — the approver's name from the directory read.
    expect(await within(panel).findByTestId('ot-fact-approved')).toHaveTextContent('v2 · Oct 9, 2026 by Purush P.');
    expect(within(panel).getByTestId('ot-versions')).toHaveTextContent('v1');
  });

  it('R-7 — a name that cannot be read shows "a team member", never an id', async () => {
    renderOurs({ namesFn: vi.fn().mockRejectedValue(new Error('403')) });
    fireEvent.click(await screen.findByRole('button', { name: 'Open details for Our RTR' }));
    const panel = await screen.findByTestId('ot-panel');
    expect(await within(panel).findByText(`v2 · Oct 9, 2026 by ${TEAM_MEMBER}`)).toBeInTheDocument();
    expect(panel).not.toHaveTextContent('u-approver');
  });

  it('the panel explains in use: the ATS sends it / Sign senders can still choose the other', async () => {
    renderOurs({ libraryFn: vi.fn().mockResolvedValue(ASTRE), selectionsFn: vi.fn().mockResolvedValue(ASTRE_SELECTED) });
    fireEvent.click(await screen.findByTestId('our-template-rtr-ours'));
    const panel = await screen.findByTestId('ot-panel');
    expect(within(panel).getByTestId('ot-fact-inuse')).toHaveTextContent('No: Standard Right to Represent is in use. Sign senders can still choose it.');
    fireEvent.click(within(panel).getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByTestId('our-template-rtr-adopted'));
    expect(within(await screen.findByTestId('ot-panel')).getByTestId('ot-fact-inuse')).toHaveTextContent('Yes. The ATS sends it, and Sign offers it as the default.');
  });

  it('R-3 — Use this one (manage): confirmation → PUT selections for the type → reload', async () => {
    const fns = renderOurs({ libraryFn: vi.fn().mockResolvedValue(ASTRE), selectionsFn: vi.fn().mockResolvedValue(ASTRE_SELECTED) });
    fireEvent.click(await screen.findByTestId('our-template-rtr-ours'));
    const panel = await screen.findByTestId('ot-panel');
    fireEvent.click(within(panel).getByTestId('ot-use-this'));
    const modal = await screen.findByTestId('ot-use-modal');
    expect(modal).toHaveTextContent('The ATS will send this template from now on, and Sign will offer it as the default.');
    fireEvent.click(within(modal).getByTestId('ot-use-confirm'));
    await waitFor(() => expect(fns.selectFn).toHaveBeenCalledWith({ document_type_id: RTR, client_id: null, template_id: 'rtr-ours' }));
    await waitFor(() => expect(fns.libraryFn).toHaveBeenCalledTimes(2));
  });

  it('R-3 / R-9 — no Use this one for authors, nor on the template already in use', async () => {
    renderOurs({ session: AUTHOR, libraryFn: vi.fn().mockResolvedValue(ASTRE), selectionsFn: vi.fn().mockResolvedValue(ASTRE_SELECTED) });
    fireEvent.click(await screen.findByTestId('our-template-rtr-ours'));
    expect(within(await screen.findByTestId('ot-panel')).queryByTestId('ot-use-this')).toBeNull();
  });

  it('one action per row: Edit opens the Studio; clicking the row opens the panel, not the Studio', async () => {
    renderOurs();
    const row = await screen.findByTestId('our-template-own-rtr');
    expect(within(row).getByTestId('ot-action-own-rtr')).toHaveTextContent('Edit');
    fireEvent.click(row);
    expect(await screen.findByTestId('ot-panel')).toBeInTheDocument();
    fireEvent.click(within(screen.getByTestId('ot-panel')).getByRole('button', { name: 'Close' }));
    fireEvent.click(within(row).getByTestId('ot-action-own-rtr'));
    expect(screen.getByTestId('where')).toHaveTextContent('/org/document-templates/own-rtr');
  });

  it('"Used in" shows the template’s own tags as app chips, or "—"', async () => {
    renderOurs({ libraryFn: vi.fn().mockResolvedValue({ ...LIBRARY, items: [DEFAULT, OWN, { ...OWN_DRAFT, products: null }] }) });
    const row = await screen.findByTestId('our-template-own-rtr');
    expect(row).toHaveTextContent('ATS');
    expect(row).toHaveTextContent('Sign');
    expect(screen.getByTestId('our-template-own-draft')).toHaveTextContent('—');
  });
});

describe('Our templates — drafts and Needs your attention (TEMPLATES-UX-1 §1.2)', () => {
  it('my draft: Continue (to the Studio) in the row and in Needs your attention', async () => {
    renderOurs();
    const attn = await screen.findByTestId('ot-attention');
    expect(attn).toHaveTextContent('Needs your attention');
    expect(within(attn).getByTestId('ot-attn-own-draft')).toHaveTextContent('Draft RTR Draft v1 started Dec 15, 2026 by you');
    expect(screen.getByTestId('our-template-status-own-draft')).toHaveTextContent('Draft v1');
    fireEvent.click(within(screen.getByTestId('our-template-own-draft')).getByTestId('ot-action-own-draft'));
    expect(screen.getByTestId('where')).toHaveTextContent('/org/document-templates/own-draft');
  });

  it('someone else’s draft: Open draft vN, with their name; authors see "Your to-do"', async () => {
    const other = { ...OWN_DRAFT, draft: { version_number: 2, created_by: 'u-deepika', created_at: '2026-12-16T10:00:00.000Z' } };
    renderOurs({ session: AUTHOR, libraryFn: vi.fn().mockResolvedValue({ ...LIBRARY, items: [DEFAULT, OWN, other] }), namesFn: vi.fn().mockResolvedValue({ 'u-deepika': 'Deepika R.' }) });
    const attn = await screen.findByTestId('ot-attention');
    expect(attn).toHaveTextContent('Your to-do');
    expect(attn).toHaveTextContent('by Deepika R.');
    expect(within(screen.getByTestId('our-template-own-draft')).getByTestId('ot-action-own-draft')).toHaveTextContent('Open draft v2');
  });

  it('an approved template with an open draft stays "In use"; the detail line says a draft is open', async () => {
    const withDraft = { ...OWN, draft: { version_number: 3, created_by: 'user-1', created_at: '2026-12-16T10:00:00.000Z' } };
    renderOurs({ libraryFn: vi.fn().mockResolvedValue({ ...LIBRARY, items: [DEFAULT, withDraft] }), selectionsFn: vi.fn().mockResolvedValue([selection({})]) });
    expect(await screen.findByTestId('our-template-status-own-rtr')).toHaveTextContent('In use');
    expect(screen.getByTestId('our-template-meta-own-rtr')).toHaveTextContent('draft v3 open');
    expect(within(screen.getByTestId('our-template-own-rtr')).getByTestId('ot-action-own-rtr')).toHaveTextContent('Continue');
  });

  it('nothing to do: no Needs your attention; an author with no drafts gets the Edit hint', async () => {
    renderOurs({ session: AUTHOR, libraryFn: vi.fn().mockResolvedValue({ ...LIBRARY, items: [DEFAULT, OWN] }) });
    expect(await screen.findByTestId('ot-author-nodrafts')).toHaveTextContent('You have no drafts. To change a template, choose Edit.');
    expect(screen.queryByTestId('ot-attention')).toBeNull();
  });

  it('more than three items: Show n more', async () => {
    const drafts = [1, 2, 3, 4, 5].map((n) => ({ ...OWN_DRAFT, id: `d${n}`, name: `Draft ${n}` }));
    renderOurs({ libraryFn: vi.fn().mockResolvedValue({ ...LIBRARY, items: drafts }) });
    const attn = await screen.findByTestId('ot-attention');
    expect(within(attn).getAllByTestId(/^ot-attn-d/)).toHaveLength(3);
    fireEvent.click(screen.getByTestId('ot-attn-more'));
    expect(within(attn).getAllByTestId(/^ot-attn-d/)).toHaveLength(5);
  });
});

describe('Our templates — Preview with sample data (PO 2026-12-17)', () => {
  const SAMPLE = { title: 'Draft RTR', html: '<p>For <span data-sample="talent.full_name">Jordan Lee</span></p>', sample_values: [{ key: 'talent.full_name', label: 'Talent full name', value: 'Jordan Lee' }], logo: null };

  it('an open draft: the panel previews the draft version with sample data (POST …/versions/:id/preview)', async () => {
    const previewFn = vi.fn().mockResolvedValue(SAMPLE);
    renderOurs({ session: AUTHOR, previewFn });
    fireEvent.click(await screen.findByRole('button', { name: 'Open details for Draft RTR' }));
    const panel = await screen.findByTestId('ot-panel');
    const btn = within(panel).getByTestId('ot-preview-sample');
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.click(btn);
    const dlg = await screen.findByTestId('sample-preview');
    expect(previewFn).toHaveBeenCalledWith('dv1');
    expect(dlg).toHaveTextContent('Draft v1');
    expect(await within(dlg).findAllByText('Jordan Lee')).not.toHaveLength(0);
    expect(within(dlg).getByTestId('sample-preview-studio')).toHaveAttribute('href', '/org/document-templates/own-draft');
  });

  it('no open draft (an approved version only): no sample preview is offered; read-only sessions never see it', async () => {
    renderOurs({ session: AUTHOR });
    fireEvent.click(await screen.findByRole('button', { name: 'Open details for Our RTR' }));
    expect(within(await screen.findByTestId('ot-panel')).queryByTestId('ot-preview-sample')).toBeNull();
  });

  it('a read-only session is not offered the draft preview', async () => {
    renderOurs({ session: READER });
    fireEvent.click(await screen.findByRole('button', { name: 'Open details for Draft RTR' }));
    expect(within(await screen.findByTestId('ot-panel')).queryByTestId('ot-preview-sample')).toBeNull();
  });
});

describe('Our templates — an Aramo update (TEMPLATES-UX-1 R-5; TEMPLATE-SYNC-1)', () => {
  const NEWER = { ...MASTER, current_version_number: 4, based_on_version_number: 3, newer_available: true };
  const UPDATED: TemplateLibraryView = { ...ASTRE, items: [DEFAULT, { ...ADOPTED, master: NEWER }, OURS_V2] };

  it('Needs your attention says "Aramo published v{n} on {date}"; the row offers Review update', async () => {
    renderOurs({ libraryFn: vi.fn().mockResolvedValue(UPDATED), selectionsFn: vi.fn().mockResolvedValue(ASTRE_SELECTED) });
    expect(await screen.findByTestId('ot-attn-rtr-adopted')).toHaveTextContent('Aramo published v4 on Dec 12, 2026');
    fireEvent.click(within(screen.getByTestId('our-template-rtr-adopted')).getByTestId('ot-action-rtr-adopted'));
    const update = await within(await screen.findByTestId('ot-panel')).findByTestId('ot-update');
    expect(update).toHaveTextContent('Aramo published v4 on Dec 12, 2026');
    // PO ruling (b) — no Compare.
    expect(screen.queryByText(/Compare/)).toBeNull();
  });

  it('Start a draft from Aramo’s version → POST draft-from-master → the Studio', async () => {
    const fns = renderOurs({
      libraryFn: vi.fn().mockResolvedValue(UPDATED),
      selectionsFn: vi.fn().mockResolvedValue(ASTRE_SELECTED),
      draftFromMasterFn: vi.fn().mockResolvedValue(vers('nv', 'rtr-adopted', 4, 'DRAFT', null)),
    });
    fireEvent.click(await screen.findByTestId('our-template-rtr-adopted'));
    fireEvent.click(await screen.findByTestId('ot-start-from-aramo'));
    await waitFor(() => expect(fns.draftFromMasterFn).toHaveBeenCalledWith('rtr-adopted'));
    expect(await screen.findByTestId('where')).toHaveTextContent('/org/document-templates/rtr-adopted');
  });

  it('Keep ours (manage) → POST keep-version → reload; authors never see Keep ours', async () => {
    const fns = renderOurs({ libraryFn: vi.fn().mockResolvedValue(UPDATED), selectionsFn: vi.fn().mockResolvedValue(ASTRE_SELECTED) });
    fireEvent.click(await screen.findByTestId('our-template-rtr-adopted'));
    fireEvent.click(await screen.findByTestId('ot-keep-ours'));
    await waitFor(() => expect(fns.keepFn).toHaveBeenCalledWith('rtr-adopted'));
    await waitFor(() => expect(fns.libraryFn).toHaveBeenCalledTimes(2));
  });

  it('C-4 — Keep ours is manage-only', async () => {
    renderOurs({ session: AUTHOR, libraryFn: vi.fn().mockResolvedValue(UPDATED), selectionsFn: vi.fn().mockResolvedValue(ASTRE_SELECTED) });
    fireEvent.click(await screen.findByTestId('our-template-rtr-adopted'));
    const panel = await screen.findByTestId('ot-panel');
    expect(within(panel).getByTestId('ot-start-from-aramo')).toBeInTheDocument();
    expect(within(panel).queryByTestId('ot-keep-ours')).toBeNull();
  });

  it('kept or not newer: nothing to do; a withdrawn default stays visible on the row', async () => {
    const withdrawn = { ...MASTER, withdrawn: { notice_at: '2026-10-21T00:00:00.000Z', effective_at: '2026-10-28T00:00:00.000Z', status: 'PENDING' as const } };
    renderOurs({ libraryFn: vi.fn().mockResolvedValue({ ...ASTRE, items: [DEFAULT, { ...ADOPTED, master: withdrawn }, { ...OURS_V2 }] }) });
    expect(await screen.findByTestId('our-template-meta-rtr-adopted')).toHaveTextContent('Withdrawn by Aramo');
    expect(screen.queryByTestId('ot-attention')).toBeNull();
  });

  it('an adopted copy’s withdrawal notice says the copy is not changed', async () => {
    const adopted = { ...NOTICE, template_id: 'own-rtr', name: 'Our RTR', master_template_id: 'def-rtr', relies_on_default: false, has_own_template: true };
    renderOurs({ noticesFn: vi.fn().mockResolvedValue(parseNotices({ notices: [adopted] })) });
    const n = await screen.findByTestId('dt-notice-own-rtr');
    expect(n).toHaveTextContent('Aramo is withdrawing the Aramo template “Our RTR” was adopted from');
    expect(n).toHaveTextContent('Your template is not changed and stays in use.');
  });
});

describe('Our templates — header, toolbar, empty states, banners', () => {
  it('R-6 — Create template: Start from blank → the Create page; Start from an Aramo template → the gallery', async () => {
    renderOurs();
    await screen.findByTestId('our-template-own-rtr');
    fireEvent.click(screen.getByTestId('ot-create'));
    expect(screen.getByTestId('ot-create-menu')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ot-create-blank'));
    expect(screen.getByTestId('where')).toHaveTextContent('/org/document-templates/new');
  });

  it('R-6 — Start from an Aramo template opens the gallery', async () => {
    renderOurs({ session: AUTHOR });
    await screen.findByTestId('our-template-own-rtr');
    fireEvent.click(screen.getByTestId('ot-create'));
    fireEvent.click(screen.getByTestId('ot-create-aramo'));
    expect(screen.getByTestId('where')).toHaveTextContent('/org/document-templates/gallery');
  });

  it('read-only sessions get no Create template', async () => {
    renderOurs({ session: READER });
    await screen.findByTestId('our-template-own-rtr');
    expect(screen.queryByTestId('ot-create')).toBeNull();
  });

  it('header: the R-10 description', async () => {
    renderOurs();
    expect(screen.getByRole('heading', { level: 1, name: 'Our templates' })).toBeInTheDocument();
    expect(screen.getByText('The documents your apps send. Changes stay a draft until an admin approves them.')).toBeInTheDocument();
    await screen.findByTestId('our-template-own-rtr');
  });

  it('tabs: Drafts shows the drafts only; search and Filters narrow; nothing matches → Clear filters', async () => {
    renderOurs({ libraryFn: vi.fn().mockResolvedValue({ ...ASTRE, items: [...ASTRE.items, OWN_DRAFT] }), selectionsFn: vi.fn().mockResolvedValue(ASTRE_SELECTED) });
    await screen.findByTestId('our-template-rtr-adopted');
    expect(screen.getByTestId('ot-tab-drafts')).toHaveTextContent('Drafts 1');
    fireEvent.click(screen.getByTestId('ot-tab-drafts'));
    expect(screen.queryByTestId('our-template-rtr-adopted')).toBeNull();
    expect(screen.getByTestId('our-template-own-draft')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ot-tab-all'));
    fireEvent.click(screen.getByTestId('ot-filters'));
    fireEvent.change(screen.getByTestId('ot-filter-source'), { target: { value: 'ours' } });
    expect(screen.getByTestId('ot-filters')).toHaveTextContent('Filters1');
    expect(screen.queryByTestId('our-template-rtr-adopted')).toBeNull();
    expect(screen.getByTestId('our-template-rtr-ours')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('ot-search'), { target: { value: 'zzz' } });
    expect(await screen.findByTestId('ot-nothing-matches')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByTestId('our-template-rtr-adopted')).toBeInTheDocument();
  });

  it('no templates yet: Browse the Template gallery + Start from blank', async () => {
    renderOurs({ libraryFn: vi.fn().mockResolvedValue({ ...LIBRARY, items: [DEFAULT] }) });
    const empty = await screen.findByTestId('our-templates-empty');
    expect(within(empty).getByRole('link', { name: 'Browse the Template gallery' })).toHaveAttribute('href', '/org/document-templates/gallery');
    expect(within(empty).getByRole('link', { name: 'Start from blank' })).toHaveAttribute('href', '/org/document-templates/new');
  });

  it('a library read failure shows an alert with Try again', async () => {
    const libraryFn = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(LIBRARY);
    renderOurs({ libraryFn });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('our-template-own-rtr')).toBeInTheDocument();
  });

  it('a grandfathered tenant-wide legacy selection shows the "Aramo starting point" banner', async () => {
    renderOurs({ selectionsFn: vi.fn().mockResolvedValue([selection({ legacy_platform: true, template_id: 'def-rtr' })]) });
    expect(await screen.findByTestId('our-templates-legacy')).toHaveTextContent(LEGACY_BANNER_TEXT);
  });

  it('no banner without a legacy selection (an ordinary or client-specific selection does not count)', async () => {
    renderOurs({ selectionsFn: vi.fn().mockResolvedValue([selection({}), selection({ client_id: 'c-1', legacy_platform: true })]) });
    await screen.findByTestId('our-template-own-rtr');
    expect(screen.queryByTestId('our-templates-legacy')).toBeNull();
  });

  it('shows a withdrawal banner per notice', async () => {
    renderOurs({ noticesFn: vi.fn().mockResolvedValue([NOTICE]) });
    expect(await screen.findByTestId('dt-notice-def-rtr')).toHaveTextContent('Aramo is withdrawing “Aramo Right to Represent”');
  });
});

describe('Our templates — Aramo forms (TEMPLATE-PRODUCT-1 §7.3 in the TEMPLATES-UX-1 layout)', () => {
  it('listed read-only with Preview; the Aramo forms tab shows only them', async () => {
    renderOurs({ formsFn: vi.fn().mockResolvedValue([FORM]) });
    const row = await screen.findByTestId('aramo-form-form-w9');
    expect(row).toHaveTextContent('Read-only · v1');
    expect(row).toHaveTextContent('Active');
    expect(within(row).getByRole('link', { name: 'Preview Form W-9' })).toHaveAttribute('href', '/org/document-templates/forms/form-w9');
    fireEvent.click(screen.getByTestId('ot-tab-forms'));
    expect(screen.queryByTestId('our-template-own-rtr')).toBeNull();
    expect(screen.getByTestId('aramo-form-form-w9')).toBeInTheDocument();
  });

  it('an admin hides a form from its panel (page count shown for fixed forms, D-5)', async () => {
    const setHiddenFn = vi.fn().mockResolvedValue({ ...FORM, hidden: true });
    renderOurs({ formsFn: vi.fn().mockResolvedValue([FORM]), setHiddenFn });
    fireEvent.click(await screen.findByTestId('aramo-form-form-w9'));
    const panel = await screen.findByTestId('ot-form-panel');
    expect(panel).toHaveTextContent('Pages6');
    fireEvent.click(within(panel).getByTestId('aramo-form-toggle-form-w9'));
    await waitFor(() => expect(setHiddenFn).toHaveBeenCalledWith('form-w9', true));
    expect(await within(screen.getByTestId('aramo-form-form-w9')).findByText('Hidden')).toBeInTheDocument();
  });

  it('authors cannot hide or show; a failed forms read hides the card', async () => {
    renderOurs({ session: AUTHOR, formsFn: vi.fn().mockResolvedValue([FORM]) });
    fireEvent.click(await screen.findByTestId('aramo-form-form-w9'));
    expect(within(await screen.findByTestId('ot-form-panel')).queryByTestId('aramo-form-toggle-form-w9')).toBeNull();
  });

  it('a failed forms read means no Aramo forms card', async () => {
    renderOurs({ formsFn: vi.fn().mockRejectedValue(new Error('down')) });
    await screen.findByTestId('our-template-own-rtr');
    expect(screen.queryByTestId('aramo-forms')).toBeNull();
    expect(screen.queryByTestId('ot-tab-forms')).toBeNull();
  });
});

describe('Create your own template (TEMPLATES-UX-1 R-6; DOC-TEMPLATE-LIB-1 T-4)', () => {
  function renderCreate(props: Partial<Parameters<typeof CreateOwnTemplate>[0]> = {}) {
    const createFn = vi.fn().mockResolvedValue({ template: { id: 'new-tpl' }, draft: { id: 'nv' } });
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={['/org/document-templates/new']}>
          <Routes>
            <Route path="/org/document-templates/new" element={<CreateOwnTemplate sessionOverride={ADMIN} libraryFn={vi.fn().mockResolvedValue(LIBRARY)} createFn={createFn} {...props} />} />
            <Route path="*" element={<Where />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );
    return createFn;
  }

  it('configurable types only, as radio cards; name counter; Create draft → a blank template → the Studio', async () => {
    const createFn = renderCreate();
    const radios = await screen.findAllByRole('radio');
    expect(radios.map((r) => r.textContent)).toEqual([expect.stringContaining('Right to Represent')]);
    expect(radios[0]).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('dt-create-submit')).toBeDisabled();
    fireEvent.change(screen.getByTestId('dt-create-name'), { target: { value: 'Healthcare RTR' } });
    expect(screen.getByTestId('dt-create-count')).toHaveTextContent('14/120');
    expect(screen.getByText(/It starts blank and belongs to your organization, so Aramo won’t send updates for it/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('dt-create-submit'));
    await waitFor(() => expect(createFn).toHaveBeenCalledWith({ document_type_id: RTR, name: 'Healthcare RTR' }));
    expect(await screen.findByTestId('where')).toHaveTextContent('/org/document-templates/new-tpl');
    // No start-from-default option on this page.
    expect(screen.queryByText(/Start from an Aramo/)).toBeNull();
  });

  it('warns when a template of the type already has the name', async () => {
    renderCreate();
    await screen.findAllByRole('radio');
    fireEvent.change(screen.getByTestId('dt-create-name'), { target: { value: 'our rtr' } });
    expect(screen.getByTestId('dt-create-dup')).toHaveTextContent('A Right to Represent template already has this name.');
  });

  it('D-8 — a server refusal shows as an alert and stays on the page', async () => {
    renderCreate({ createFn: vi.fn().mockRejectedValue(new Error('this document type is not configurable')) });
    await screen.findAllByRole('radio');
    fireEvent.change(screen.getByTestId('dt-create-name'), { target: { value: 'X' } });
    fireEvent.click(screen.getByTestId('dt-create-submit'));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByTestId('where')).toBeNull();
  });

  it('read-only sessions cannot create', () => {
    renderCreate({ sessionOverride: READER });
    expect(screen.getByTestId('dt-create-noaccess')).toBeInTheDocument();
  });
});

describe('withdrawal notices client (T-6 GET /v1/document-templates/notices)', () => {
  it('parses { notices } and drops unrecognisable entries', () => {
    expect(parseNotices({ notices: [NOTICE, { foo: 1 }, { ...NOTICE, status: 'OTHER' }] })).toEqual([NOTICE]);
    expect(parseNotices(null)).toEqual([]);
    expect(parseNotices([NOTICE])).toEqual([]);
  });

  it('message: pending vs in effect, and the fallback to the organization’s own template', () => {
    const fmt = (s: string) => s.slice(0, 10);
    expect(noticeMessage(NOTICE, fmt, false)).toContain('Your administrators will choose');
    expect(noticeMessage({ ...NOTICE, has_own_template: true }, fmt, true)).toContain('your own approved template for this document type is used');
    expect(noticeMessage({ ...NOTICE, status: 'IN_EFFECT' }, fmt, true)).toContain('Aramo withdrew “Aramo Right to Represent” on 2026-10-28');
  });

  it('a failed notices read means no banner', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ error: { code: 'NOT_FOUND' } }), { status: 404, headers: { 'Content-Type': 'application/json' } }));
    await expect(fetchTemplateNotices()).resolves.toEqual([]);
  });
});

describe('Org routing — org_access (§4.3)', () => {
  function productsView(access: 'admin' | 'templates' | 'none') {
    return {
      tenant_id: 'tenant-abc',
      products: [{ key: 'org', subscribed: true, authorized: access !== 'none', available: access !== 'none', entry_path: '/org/', reason: null, org_access: access }],
    };
  }
  function mockApi(access: 'admin' | 'templates' | 'none') {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('/v1/me/products')) return okJson(productsView(access));
      if (url.startsWith('/v1/me')) return okJson({ user: { display_name: 'Olive', email: 'o@acme.test' }, roles: [], tenant: { display_name: 'Acme', status: 'ACTIVE' } });
      if (url.startsWith('/v1/document-templates/library')) return okJson(LIBRARY);
      if (url.startsWith('/v1/document-templates/selections')) return okJson({ items: [] });
      if (url.startsWith('/v1/document-templates/notices')) return okJson({ notices: [] });
      if (/\/v1\/document-templates\/[^/]+\/versions/.test(url)) return okJson([]);
      return okJson({});
    });
  }
  function renderAt(path: string, session: Session) {
    return render(
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="org/*" element={<OrgAdminRoutes session={session} />} />
            <Route path="/" element={<Where />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );
  }

  it('a template author lands on Our templates and can open the gallery', async () => {
    mockApi('templates');
    renderAt('/org', AUTHOR);
    expect(await screen.findByTestId('our-templates')).toBeInTheDocument();
    // TEMPLATES-UX-1 R-6 — Create template → Start from an Aramo template.
    fireEvent.click(await screen.findByTestId('ot-create'));
    fireEvent.click(screen.getByTestId('ot-create-aramo'));
    expect(await screen.findByTestId('template-gallery')).toBeInTheDocument();
  });

  it('org_access none is sent to App Home with the denial notice', async () => {
    mockApi('none');
    renderAt('/org/document-templates', makeSession(['talent:read']));
    expect(await screen.findByTestId('where')).toHaveTextContent('/');
  });
});



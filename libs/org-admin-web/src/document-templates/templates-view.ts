import {
  TEMPLATE_PRODUCT_KEYS,
  orderedProducts,
  templateMasterBadge,
  type TemplateLibraryItem,
  type TemplateLibraryView,
  type TemplateProductKey,
  type TemplateSelectionView,
} from '@aramo/document-templates-web';

// ORG-UX-1 (Directive v1.0 LOCKED §5, §8.8; handoff rev. Oct 21 §6.8/§6.9) — pure
// derivations shared by Our templates and the Template gallery. No template business
// truth: the server owns the lifecycle, adoption and resolution.

/** The seeded Right-to-Represent document type key. */
export const RTR_TYPE_KEY = 'RIGHT_TO_REPRESENT';

// TEMPLATE-STUDIO-1 S-2 (directive §4.1; conforming amendment #2) — the gallery is
// BACKEND-DRIVEN: one card per published Aramo default in GET /v1/document-templates/library
// (owner_scope PLATFORM; current versions only, withdrawn defaults excluded by the server).
// The static GALLERY_ENTRIES list and its "Not configurable yet" cards are retired. A fallback
// description stays front-end, keyed by the document-type key (G13 data copy).
//
// TEMPLATE-PRODUCT-1 §4.1 / §6.4 (divergence D25) — the category is DATA: the document type's
// `category` (Platform Admin → Document types), returned in `document_types[].category`. The
// category chips are the distinct categories of the actual cards (plus All). The key map below
// is only the fallback for a type whose category is not set (null / blank, or an older server),
// and "Other" after that.

/** A gallery category: the document type's own category (free text set in Platform Admin). */
export type GalleryCategory = string;

/** The last-resort category of a card whose type has none (and no fallback below). */
export const OTHER_CATEGORY = 'Other';

/**
 * The preferred chip order for the categories the product has used so far; any other category
 * follows alphabetically, and "Other" is always last. A chip shows only when at least one card
 * is in it (empty categories are hidden).
 */
export const GALLERY_CATEGORIES: readonly string[] = ['Recruiting', 'Hiring', 'Legal', 'Pre-start'];

/** Fallback category by document-type key, used only when the type's `category` is not set. */
export const DOCUMENT_TYPE_CATEGORY: Readonly<Record<string, string>> = {
  RIGHT_TO_REPRESENT: 'Recruiting',
  OFFER_LETTER: 'Hiring',
  CLIENT_NDA: 'Legal',
  BACKGROUND_AUTHORIZATION: 'Pre-start',
  I9: 'Pre-start',
};

// Handoff §6.9 "Contents (exact copy)" — used when a default carries no description.
export const DOCUMENT_TYPE_DESCRIPTION: Readonly<Record<string, string>> = {
  RIGHT_TO_REPRESENT: 'Authorizes your firm to submit the talent to one client for one requisition, with the agreed pay rate.',
  OFFER_LETTER: 'Confirms the role, start date, pay and terms offered to a talent before they start.',
  CLIENT_NDA: 'Mutual confidentiality agreement with a client before you share talent or requisition details.',
  BACKGROUND_AUTHORIZATION: 'The talent’s consent for a background screening provider to run checks before placement.',
  I9: 'Employment eligibility verification collected from the talent before the start date.',
};

export type GalleryState =
  /** The organization has no template of this document type: preview, then Adopt. */
  | { readonly kind: 'adoptable' }
  /** The organization already has a template of this type: link to it. */
  | { readonly kind: 'in-ours'; readonly ourTemplateId: string };

export interface GalleryCard {
  /** The Aramo default's library id (opens /aramo/:id). */
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly category: GalleryCategory;
  readonly state: GalleryState;
  /** TEMPLATE-PRODUCT-1 §6.4 — the default's product tags (the product chips filter on them). */
  readonly products: readonly string[];
  /** TEMPLATES-UX-1 D-5 — the Aramo default's current version number. */
  readonly version: number | null;
  /** TEMPLATES-UX-1 D-5 — who signs it (the current version's signing roles, in order). */
  readonly signerRoles: readonly string[];
}

/** The organization's own template of a document type (tenant-wide first), if any. */
export function ourTemplateOfType(library: TemplateLibraryView, documentTypeId: string): TemplateLibraryItem | null {
  const own = library.items.filter((i) => i.owner_scope === 'TENANT' && i.document_type_id === documentTypeId);
  return own.find((i) => i.client_id === null) ?? own[0] ?? null;
}

/**
 * One card per published Aramo default (PLATFORM item) of a template-driven document type.
 * The server lists only current, published, not-withdrawn defaults for the organization's
 * entitled products (TEMPLATE-PRODUCT-1 §6.3); `configurable` keeps the adoptable-types rule
 * (configured editable types, §5.1).
 */
export function buildGalleryCards(library: TemplateLibraryView): GalleryCard[] {
  const typeKey = new Map(library.document_types.map((t) => [t.id, t.key]));
  const typeCategory = new Map(library.document_types.map((t) => [t.id, t.category ?? null]));
  return library.items
    .filter((i) => i.owner_scope === 'PLATFORM' && i.configurable)
    .map((i) => {
      const key = typeKey.get(i.document_type_id) ?? '';
      const ours = ourTemplateOfType(library, i.document_type_id);
      const description = i.description !== null && i.description.trim() !== '' ? i.description : (DOCUMENT_TYPE_DESCRIPTION[key] ?? '');
      return {
        id: i.id,
        name: i.name,
        description,
        category: galleryCategoryOf(typeCategory.get(i.document_type_id) ?? null, key),
        state: ours !== null ? { kind: 'in-ours', ourTemplateId: ours.id } : { kind: 'adoptable' },
        products: orderedProducts(i.products ?? []),
        version: i.current_version_number,
        signerRoles: i.signer_roles ?? [],
      };
    });
}

/**
 * TEMPLATE-PRODUCT-1 §6.4 — the gallery's product chips: the template products the
 * organization is entitled to (canonical order). An older server that does not say → every
 * product.
 */
export function galleryProducts(library: TemplateLibraryView): TemplateProductKey[] {
  const entitled = library.entitled_products;
  return TEMPLATE_PRODUCT_KEYS.filter((k) => entitled === undefined || entitled.includes(k));
}

/** Chip counts per product (a card counts under each of its tags). */
export function productCounts(cards: readonly Pick<GalleryCard, 'products'>[], products: readonly string[]): Readonly<Record<string, number>> {
  const counts: Record<string, number> = { All: cards.length };
  for (const p of products) counts[p] = cards.filter((c) => c.products.includes(p)).length;
  return counts;
}

/**
 * D25 — a card's category: the document type's `category` when set (trimmed), else the
 * fallback by type key, else "Other".
 */
export function galleryCategoryOf(category: string | null | undefined, typeKey: string): GalleryCategory {
  const own = typeof category === 'string' ? category.trim() : '';
  if (own !== '') return own;
  return DOCUMENT_TYPE_CATEGORY[typeKey] ?? OTHER_CATEGORY;
}

/**
 * D25 — the category chips (without All): each distinct category of the cards, in the preferred
 * order (GALLERY_CATEGORIES), then any other alphabetically, "Other" last.
 */
export function galleryCategories(cards: readonly Pick<GalleryCard, 'category'>[]): GalleryCategory[] {
  const position = (c: string): number => {
    if (c === OTHER_CATEGORY) return Number.MAX_SAFE_INTEGER;
    const i = GALLERY_CATEGORIES.indexOf(c);
    return i === -1 ? GALLERY_CATEGORIES.length : i;
  };
  return [...new Set(cards.map((c) => c.category))].sort((a, b) => position(a) - position(b) || a.localeCompare(b));
}

/** Chip counts (All + each category present) from the actual cards. */
export function categoryCounts(cards: readonly Pick<GalleryCard, 'category'>[]): Readonly<Record<string, number>> {
  const counts: Record<string, number> = { All: cards.length };
  for (const c of cards) counts[c.category] = (counts[c.category] ?? 0) + 1;
  return counts;
}

/** ORG-UX-1 §5.3 — a grandfathered tenant-wide selection of an Aramo default. */
export function hasLegacySelection(selections: readonly TemplateSelectionView[]): boolean {
  return selections.some((s) => s.client_id === null && s.legacy_platform === true);
}

// ── TEMPLATES-UX-1 (Directive v1.0 LOCKED 9a3efd9b) — Our templates redesign ────────────────
// One card per document type; one status pill and one action per row; a details side panel.
// "In use" is the SELECTION (TenantTemplateSelection: one choice per document type and optional
// client, shared by every app — §2.3, D-1), never the template's own status.

/** R-2 — the row's one status. */
export type TemplateUseStatus =
  /** The selected template of its type (or of its client). */
  | { readonly kind: 'in-use' }
  /** Approved, but another template of its type is selected. */
  | { readonly kind: 'approved' }
  /** No approved version yet; a draft is open. */
  | { readonly kind: 'draft'; readonly version: number }
  /** No approved version and no draft. */
  | { readonly kind: 'not-active' };

export const USE_STATUS_LABEL: Readonly<Record<TemplateUseStatus['kind'], string>> = {
  'in-use': 'In use',
  approved: 'Approved · not in use',
  draft: 'Draft',
  'not-active': 'Not active',
};

export function useStatusLabel(s: TemplateUseStatus): string {
  return s.kind === 'draft' ? `Draft v${s.version}` : USE_STATUS_LABEL[s.kind];
}

export interface TemplateCardRow {
  readonly id: string;
  readonly name: string;
  readonly documentTypeId: string;
  readonly typeName: string;
  readonly clientId: string | null;
  readonly source: 'aramo' | 'ours';
  /** The approved (current) version number, null when none. */
  readonly approvedVersion: number | null;
  /** When the current version was approved (the library's updated_at when there is one). */
  readonly approvedAt: string | null;
  readonly draft: { readonly version: number; readonly by: string; readonly at: string } | null;
  readonly products: readonly string[];
  readonly status: TemplateUseStatus;
  /** Sign-tagged and approved but not in use: Sign senders can still choose it (R-2). */
  readonly signCanStillChoose: boolean;
  /** R-5 — an Aramo update waiting (newer master, not kept). */
  readonly update: { readonly version: number | null; readonly at: string | null } | null;
  readonly masterBadge: string | null;
  readonly basedOnAramoVersion: number | null;
  readonly updatedAt: string;
}

export interface DocumentTypeGroup {
  readonly documentTypeId: string;
  readonly name: string;
  readonly rows: readonly TemplateCardRow[];
}

/** Template ids that a selection names (tenant-wide or per client). */
export function selectedTemplateIds(selections: readonly TemplateSelectionView[]): ReadonlySet<string> {
  return new Set(selections.map((s) => s.template_id));
}

/**
 * R-2 / R-4 / R-5 — one row per organization template, from the library alone (no versions
 * reads): the draft and the Aramo update date come from the library item itself.
 */
export function buildTemplateCardRows(library: TemplateLibraryView, selections: readonly TemplateSelectionView[]): TemplateCardRow[] {
  const typeName = new Map(library.document_types.map((t) => [t.id, t.name]));
  const selected = selectedTemplateIds(selections);
  return library.items
    .filter((i) => i.owner_scope === 'TENANT')
    .map((t) => {
      const approved = t.current_version_id !== null && t.current_version_number !== null ? t.current_version_number : null;
      const draft = t.draft ?? null;
      const status: TemplateUseStatus =
        approved !== null
          ? selected.has(t.id)
            ? { kind: 'in-use' }
            : { kind: 'approved' }
          : draft !== null
            ? { kind: 'draft', version: draft.version_number }
            : { kind: 'not-active' };
      const products = orderedProducts(t.products ?? []);
      const m = t.master ?? null;
      return {
        id: t.id,
        name: t.name,
        documentTypeId: t.document_type_id,
        typeName: typeName.get(t.document_type_id) ?? 'Document',
        clientId: t.client_id,
        source: m !== null ? 'aramo' : 'ours',
        approvedVersion: approved,
        approvedAt: approved !== null ? t.updated_at : null,
        draft: draft === null ? null : { version: draft.version_number, by: draft.created_by, at: draft.created_at },
        products,
        status,
        signCanStillChoose: status.kind === 'approved' && products.includes('sign'),
        update: m !== null && m.newer_available ? { version: m.current_version_number, at: m.current_version_activated_at ?? null } : null,
        masterBadge: templateMasterBadge(m),
        basedOnAramoVersion: m?.based_on_version_number ?? null,
        updatedAt: draft !== null && draft.created_at > t.updated_at ? draft.created_at : t.updated_at,
      };
    });
}

/** A row needs attention: an open draft, or an Aramo update waiting. */
export function needsAttention(r: TemplateCardRow): boolean {
  return r.draft !== null || r.update !== null;
}

export type TemplateSort = 'attention' | 'recent' | 'az';

export function sortRows(rows: readonly TemplateCardRow[], sort: TemplateSort): TemplateCardRow[] {
  const az = (a: TemplateCardRow, b: TemplateCardRow): number => a.name.localeCompare(b.name);
  const recent = (a: TemplateCardRow, b: TemplateCardRow): number => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0);
  if (sort === 'az') return [...rows].sort(az);
  if (sort === 'recent') return [...rows].sort((a, b) => recent(a, b) || az(a, b));
  const order = (r: TemplateCardRow): number => (needsAttention(r) ? 0 : r.status.kind === 'in-use' ? 1 : 2);
  return [...rows].sort((a, b) => order(a) - order(b) || az(a, b));
}

/** One card per document type (types A–Z), rows sorted within each card. */
export function groupByDocumentType(rows: readonly TemplateCardRow[], sort: TemplateSort): DocumentTypeGroup[] {
  const groups = new Map<string, { name: string; rows: TemplateCardRow[] }>();
  for (const r of rows) {
    const g = groups.get(r.documentTypeId) ?? { name: r.typeName, rows: [] };
    g.rows.push(r);
    groups.set(r.documentTypeId, g);
  }
  return [...groups.entries()]
    .map(([documentTypeId, g]) => ({ documentTypeId, name: g.name, rows: sortRows(g.rows, sort) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export interface TemplateFilters {
  readonly documentTypeId: string;
  readonly product: string;
  readonly source: '' | 'aramo' | 'ours';
  readonly status: '' | TemplateUseStatus['kind'];
}

export const NO_FILTERS: TemplateFilters = { documentTypeId: '', product: '', source: '', status: '' };

export function activeFilterCount(f: TemplateFilters): number {
  return [f.documentTypeId, f.product, f.source, f.status].filter((v) => v !== '').length;
}

export function filterRows(rows: readonly TemplateCardRow[], q: string, f: TemplateFilters): TemplateCardRow[] {
  const query = q.trim().toLowerCase();
  return rows.filter(
    (r) =>
      (query === '' || r.name.toLowerCase().includes(query) || r.typeName.toLowerCase().includes(query)) &&
      (f.documentTypeId === '' || r.documentTypeId === f.documentTypeId) &&
      (f.product === '' || r.products.includes(f.product)) &&
      (f.source === '' || r.source === f.source) &&
      (f.status === '' || r.status.kind === f.status),
  );
}

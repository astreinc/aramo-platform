// SIGN-FREE-PARITY-1 A3 §3 — runs under vitest and mobile Jest (globals only).
import {
  CLOUD_PICKER_COPY,
  CLOUD_PICKER_MAX_FILES,
  MAX_PDF_BYTES,
  MAX_WORD_BYTES,
  cloudItemState,
  cloudPickerFirstView,
  cloudRowLabel,
  cloudProviderHasView,
  cloudSizeLabel,
  isCloudView,
  nextCloudSort,
  sortCloudItems,
  spokenAge,
  toggleAllCloudPicks,
  toggleCloudPick,
  type CloudPick,
  type CloudPickerItem,
} from '../index.js';

const file = (id: string, name: string, size: number | null, modified_at: string | null = null): CloudPickerItem => ({ id, name, kind: 'file', mime_type: null, size, modified_at });
const folder = (id: string, name: string): CloudPickerItem => ({ id, name, kind: 'folder', mime_type: null, size: null, modified_at: null });

describe('cloudItemState', () => {
  it('a PDF up to 25 MB is selectable; one byte over is not, with the reason', () => {
    expect(cloudItemState(file('a', 'a.pdf', MAX_PDF_BYTES))).toEqual({ selectable: true, reason: null, converted: false });
    expect(cloudItemState(file('a', 'a.pdf', MAX_PDF_BYTES + 1))).toEqual({ selectable: false, reason: 'Over 25 MB', converted: false });
  });

  it('a Word file up to 20 MB is selectable and converted; over 20 MB is not', () => {
    expect(cloudItemState(file('w', 'Offer.DOCX', MAX_WORD_BYTES))).toEqual({ selectable: true, reason: null, converted: true });
    expect(cloudItemState(file('w', 'Offer.doc', MAX_WORD_BYTES + 1))).toEqual({ selectable: false, reason: 'Over 20 MB', converted: true });
  });

  it('an unknown size is selectable (the server checks); a folder never is', () => {
    expect(cloudItemState(file('a', 'a.pdf', null)).selectable).toBe(true);
    expect(cloudItemState(folder('f', 'Contracts'))).toEqual({ selectable: false, reason: null, converted: false });
  });
});

describe('sortCloudItems', () => {
  const items = [
    file('b', 'beta.pdf', 300, '2026-12-01T00:00:00Z'),
    folder('z', 'Zeta'),
    file('a', 'Alpha.pdf', 100, '2026-12-10T00:00:00Z'),
    folder('c', 'contracts'),
    file('n', 'none.pdf', null, null),
  ];

  it('default: folders first, then by name (case-insensitive)', () => {
    expect(sortCloudItems(items, null, 'folder').map((i) => i.id)).toEqual(['c', 'z', 'a', 'b', 'n']);
  });

  it('Recent without a column sort: newest first, unknown dates last', () => {
    expect(sortCloudItems(items.filter((i) => i.kind === 'file'), null, 'recent').map((i) => i.id)).toEqual(['a', 'b', 'n']);
  });

  it('a column sort keeps folders first', () => {
    expect(sortCloudItems(items, { key: 'size', dir: 'desc' }, 'folder').map((i) => i.id)).toEqual(['c', 'z', 'b', 'a', 'n']);
    expect(sortCloudItems(items, { key: 'modified', dir: 'asc' }, 'search').map((i) => i.id)).toEqual(['c', 'z', 'n', 'b', 'a']);
    expect(sortCloudItems(items, { key: 'name', dir: 'desc' }, 'folder').map((i) => i.id)).toEqual(['z', 'c', 'n', 'b', 'a']);
  });

  it('nextCloudSort: names start A→Z, dates and sizes largest first; a second click flips', () => {
    expect(nextCloudSort(null, 'name')).toEqual({ key: 'name', dir: 'asc' });
    expect(nextCloudSort(null, 'modified')).toEqual({ key: 'modified', dir: 'desc' });
    expect(nextCloudSort({ key: 'size', dir: 'desc' }, 'size')).toEqual({ key: 'size', dir: 'asc' });
    expect(nextCloudSort({ key: 'size', dir: 'desc' }, 'name')).toEqual({ key: 'name', dir: 'asc' });
  });
});

describe('selection', () => {
  const many = Array.from({ length: CLOUD_PICKER_MAX_FILES + 2 }, (_, i) => file(`f${i}`, `f${i}.pdf`, 10));

  it('ticks and unticks, and keeps picks from other folders', () => {
    const kept: CloudPick[] = [{ id: 'other', name: 'other.pdf', size: 1 }];
    const on = toggleCloudPick(kept, many[0]);
    expect(on.selected.map((p) => p.id)).toEqual(['other', 'f0']);
    expect(toggleCloudPick(on.selected, many[0]).selected.map((p) => p.id)).toEqual(['other']);
  });

  it('refuses the 11th file and reports the cap', () => {
    let sel: CloudPick[] = [];
    for (const f of many.slice(0, CLOUD_PICKER_MAX_FILES)) sel = toggleCloudPick(sel, f).selected;
    const r = toggleCloudPick(sel, many[CLOUD_PICKER_MAX_FILES]);
    expect(r.capped).toBe(true);
    expect(r.selected).toHaveLength(CLOUD_PICKER_MAX_FILES);
  });

  it('never ticks a file over its limit or a folder', () => {
    expect(toggleCloudPick([], file('big', 'big.pdf', MAX_PDF_BYTES + 1)).selected).toEqual([]);
    expect(toggleCloudPick([], folder('f', 'F')).selected).toEqual([]);
  });

  it('select all ticks up to the cap, and unticks when all shown are ticked', () => {
    const all = toggleAllCloudPicks([], many);
    expect(all.selected).toHaveLength(CLOUD_PICKER_MAX_FILES);
    expect(all.capped).toBe(true);
    const few = many.slice(0, 3).concat([file('big', 'big.pdf', MAX_PDF_BYTES + 1)]);
    const on = toggleAllCloudPicks([], few);
    expect(on.selected.map((p) => p.id)).toEqual(['f0', 'f1', 'f2']);
    expect(toggleAllCloudPicks(on.selected, few).selected).toEqual([]);
  });
});

describe('views and copy', () => {
  it('A4 G-6: no provider lists Recent or Shared now (Google Drive is picked in Google\'s picker)', () => {
    for (const p of ['google_drive', 'onedrive', 'dropbox', 'box'] as const) {
      expect(cloudProviderHasView(p, 'recent')).toBe(false);
      expect(cloudProviderHasView(p, 'shared')).toBe(false);
    }
    expect(cloudPickerFirstView('google_drive')).toBe('folder');
    expect(cloudPickerFirstView('box')).toBe('folder');
    expect(isCloudView('recent')).toBe(true);
    expect(isCloudView('starred')).toBe(false);
  });

  it('sizes and labels', () => {
    expect(cloudSizeLabel(421888)).toBe('412 KB');
    expect(cloudSizeLabel(1258291)).toBe('1.2 MB');
    expect(cloudSizeLabel(null)).toBe('—');
    expect(CLOUD_PICKER_COPY.add(1)).toBe('Add document');
    expect(CLOUD_PICKER_COPY.add(3)).toBe('Add 3 documents');
    expect(CLOUD_PICKER_COPY.added_meta('google_drive', 90112, true)).toBe('From Google Drive · 88 KB · Converted from Word');
  });
});

describe('spoken row label (A3 §5.5)', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  it('reads name, size, age and state', () => {
    expect(cloudRowLabel(file('c', 'Contract.pdf', 1258291, '2026-12-08T12:00:00Z'), false, now)).toBe('Contract.pdf, 1.2 MB, modified 3 days ago, not selected');
    expect(cloudRowLabel(file('w', 'Offer.docx', 2048, '2026-12-11T09:00:00Z'), true, now)).toBe('Offer.docx, 2 KB, modified today, Converted to PDF, selected');
    expect(cloudRowLabel(file('b', 'Scan.pdf', MAX_PDF_BYTES + 1, null), false, now)).toBe('Scan.pdf, 25.0 MB, can’t be added: Over 25 MB');
    expect(cloudRowLabel(folder('f', 'HR'), false, now)).toBe('Open folder HR');
    expect(spokenAge('2026-12-10T12:00:00Z', now)).toBe('yesterday');
  });
});

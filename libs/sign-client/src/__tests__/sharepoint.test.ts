// Runs under vitest and mobile Jest (globals only).
import {
  CLOUD_PROVIDERS,
  CLOUD_PROVIDER_FEATURE_KEYS,
  REFUSAL_COPY,
  refusalMessage,
  SHAREPOINT_COPY,
  SHAREPOINT_FEATURE_KEY,
  SHAREPOINT_LABEL,
  normalizeSharePointFolderPath,
  sharePointFiledLine,
  sharePointFilingSegments,
  sharePointLibraryLabel,
  sharePointAddedMeta,
} from '../index.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-7 / R-8 — the shared SharePoint words
// and rules used by sign-service, sign-web and the app.

describe('SharePoint plan key (R-8)', () => {
  it('is sign.cloud_sharepoint, listed with the cloud keys, and SharePoint is never a per-user provider (S-6)', () => {
    expect(SHAREPOINT_FEATURE_KEY).toBe('sign.cloud_sharepoint');
    expect(CLOUD_PROVIDER_FEATURE_KEYS.sharepoint).toBe('sign.cloud_sharepoint');
    expect((CLOUD_PROVIDERS as readonly string[]).includes('sharepoint')).toBe(false);
  });

  it('a refused plan key reads "SharePoint filing isn’t available yet."', () => {
    expect(refusalMessage({ code: 'ESIGN_FEATURE_NOT_AVAILABLE', status: 403, details: { feature_key: 'sign.cloud_sharepoint' } })).toBe(SHAREPOINT_COPY.not_available);
    expect(REFUSAL_COPY['sharepoint_site_not_granted']).toContain('SharePoint site');
  });
});

describe('Filed in SharePoint line (R-7)', () => {
  it('shows "Filed in SharePoint · Open" only when a filed copy exists', () => {
    expect(sharePointFiledLine({ filed: { filed_at: '2026-12-14T00:00:00Z', web_url: 'https://c.sharepoint.com/x', files: 1 }, status: null })).toEqual({
      text: 'Filed in SharePoint',
      open: 'Open',
      url: 'https://c.sharepoint.com/x',
    });
    expect(sharePointFiledLine({ filed: null, status: 'pending' })).toBeNull();
    expect(sharePointFiledLine({ filed: null, status: 'failed' })).toBeNull();
    expect(sharePointFiledLine(null)).toBeNull();
    expect(sharePointFiledLine(undefined)).toBeNull();
  });

  it('labels a library "Site › Library" and the source "SharePoint"', () => {
    expect(SHAREPOINT_LABEL).toBe('SharePoint');
    expect(sharePointLibraryLabel({ site_name: 'Legal', name: 'Contracts' })).toBe('Legal › Contracts');
    expect(sharePointAddedMeta(1024 * 1024, true)).toBe('From SharePoint · 1.0 MB · Converted from Word');
    expect(sharePointAddedMeta(null, false)).toMatch(/^From SharePoint · /);
  });

  it('never says "Sites" alone (S-12)', () => {
    for (const v of Object.values(SHAREPOINT_COPY)) {
      const text = typeof v === 'function' ? v('A', 'B') : v;
      expect(text).not.toMatch(/(^|[^t] )Sites\b/);
    }
  });
});

describe('folder rule (R-7: <folder>/<year>/<month>)', () => {
  it('normalises a typed folder path', () => {
    expect(normalizeSharePointFolderPath(' Contracts / Signed/ ')).toBe('Contracts/Signed');
    expect(normalizeSharePointFolderPath('')).toBe('');
    expect(normalizeSharePointFolderPath(undefined)).toBe('');
    expect(normalizeSharePointFolderPath(null)).toBe('');
  });

  it('refuses what SharePoint refuses', () => {
    for (const bad of ['a/../b', 'a/./b', 'a:b', 'x?', 'a#b', 'a%b', 'end.', 'a\\b', 7, 'x'.repeat(121), Array.from({ length: 11 }, () => 'a').join('/')]) {
      expect(normalizeSharePointFolderPath(bad)).toBeNull();
    }
  });

  it('files under the folder, then the completion year and two-digit month (UTC)', () => {
    expect(sharePointFilingSegments('Contracts/Signed', new Date('2026-03-31T23:30:00Z'))).toEqual(['Contracts', 'Signed', '2026', '03']);
    expect(sharePointFilingSegments('', '2026-12-01T00:00:00Z')).toEqual(['2026', '12']);
  });
});

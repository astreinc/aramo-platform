// SIGN-FREE-PARITY-1 S6 — runs under vitest and mobile Jest (globals only).
import {
  CLOUD_PROVIDERS,
  CLOUD_PROVIDER_FEATURE_KEYS,
  CLOUD_STORAGE_COPY,
  cloudConnectResultOf,
  cloudProvidersOf,
  isCloudProvider,
  refusalMessage,
  signedCopyName,
  cloudCopyLine,
  cloudSaveActionLabel,
  cloudSavedMessage,
  type CloudCopyView,
} from '../index.js';

describe('cloud storage providers', () => {
  it('lists the four providers with a launch key each', () => {
    expect([...CLOUD_PROVIDERS]).toEqual(['google_drive', 'onedrive', 'dropbox', 'box']);
    expect(CLOUD_PROVIDER_FEATURE_KEYS.onedrive).toBe('sign.cloud_onedrive');
  });

  it('reads only what the server offers, in display order, ignoring unknown values', () => {
    expect(cloudProvidersOf({ cloud_storage: ['box', 'google_drive', 'ftp'] })).toEqual(['google_drive', 'box']);
    expect(cloudProvidersOf({})).toEqual([]);
    expect(cloudProvidersOf(null)).toEqual([]);
    expect(cloudProvidersOf({ cloud_storage: 'box' })).toEqual([]);
  });

  it('isCloudProvider accepts only a known id', () => {
    expect(isCloudProvider('dropbox')).toBe(true);
    expect(isCloudProvider('Dropbox')).toBe(false);
    expect(isCloudProvider(undefined)).toBe(false);
  });
});

describe('cloudConnectResultOf', () => {
  it('reads the status and provider from a query', () => {
    expect(cloudConnectResultOf('?cloud_storage=connected&provider=onedrive')).toEqual({ status: 'connected', provider: 'onedrive' });
    expect(cloudConnectResultOf('aramosign://cloud-storage?cloud_storage=failed&provider=box')).toEqual({ status: 'failed', provider: 'box' });
  });

  it('is null without a known status; an unknown provider reads as null', () => {
    expect(cloudConnectResultOf('?tab=sent')).toBeNull();
    expect(cloudConnectResultOf('?cloud_storage=weird')).toBeNull();
    expect(cloudConnectResultOf('?cloud_storage=cancelled&provider=x')).toEqual({ status: 'cancelled', provider: null });
  });
});

describe('copy', () => {
  it('names the signed copy like the web download', () => {
    expect(signedCopyName('Offer letter')).toBe('Offer letter (signed).pdf');
    expect(signedCopyName('  ')).toBe('Document (signed).pdf');
  });

  it('maps the cloud refusals and the dark launch keys to plain copy', () => {
    expect(refusalMessage({ code: 'INVALID_REQUEST', reason: 'cloud_reconnect_required' })).toContain('connected again');
    expect(refusalMessage({ code: 'ESIGN_FEATURE_NOT_AVAILABLE', details: { feature_key: 'sign.cloud_box' } })).toBe('Box isn’t available yet.');
    expect(CLOUD_STORAGE_COPY.save_to('google_drive')).toBe('Save to Google Drive');
  });
});

// SIGN-FREE-PARITY-1 A6 R-4 / R-5 — the same words on web and app.
describe('A6 — saved copies', () => {
  const saved = { saved_at: '2026-12-12T12:00:00.000Z', web_url: 'https://drive/x', files: 1, saved_by: 'AUTO' as const };
  const row = (over: Partial<CloudCopyView>): CloudCopyView => ({ provider: 'google_drive', label: 'Google Drive', saved: null, auto_save: null, reason: null, ...over });

  it('status line: saved (with the link), saving, failed', () => {
    expect(cloudCopyLine(row({ saved }))).toEqual({ text: 'Saved to Google Drive', tone: 'ok', url: 'https://drive/x' });
    expect(cloudCopyLine(row({ auto_save: 'pending' }))).toEqual({ text: 'Saving to Google Drive…', tone: 'busy', url: null });
    expect(cloudCopyLine(row({ auto_save: 'failed', reason: 'cloud_reconnect_required' }))?.text).toBe('Couldn’t save to Google Drive. Connect it again, then use Save to…');
    expect(cloudCopyLine(row({}))).toBeNull();
  });

  it('the save action reads "Update in …" once a copy is there', () => {
    expect(cloudSaveActionLabel('google_drive', [])).toBe('Save to Google Drive');
    expect(cloudSaveActionLabel('google_drive', [row({ saved })])).toBe('Update in Google Drive');
    expect(cloudSaveActionLabel('onedrive', [row({ saved })])).toBe('Save to OneDrive');
  });

  it('after saving: "Updated in …" only when every file was replaced', () => {
    expect(cloudSavedMessage('google_drive', 'Aramo Sign', [{ replaced: true }])).toBe('Updated in Google Drive in “Aramo Sign”.');
    expect(cloudSavedMessage('google_drive', 'Aramo Sign', [{ replaced: false }])).toBe('Saved to Google Drive in “Aramo Sign”.');
    expect(cloudSavedMessage('google_drive', 'Aramo Sign', [{}])).toBe('Saved to Google Drive in “Aramo Sign”.');
  });
});

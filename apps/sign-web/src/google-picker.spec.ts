import { GOOGLE_PICKER_COPY } from '@aramo/sign-client';
import { afterEach, describe, expect, it } from 'vitest';

import { allowOriginReferrer, pickFromGoogleDrive, type GooglePickerNamespace } from './google-picker';

// SIGN-FREE-PARITY-1 A4 — Google's picker gets its four tabs named (without names Google shows
// "Google Drive" on three of them), in order: Recent, My Drive, Shared with me, Starred.

function fakePicker(opts: { onShow?: 'cancel' | 'pick' | 'throw' } = {}) {
  const labels: string[] = [];
  const seen: { referrer: string | null } = { referrer: null };
  let callback: ((data: Record<string, unknown>) => void) | null = null;
  class DocsView {
    label: string | null = null;
    setMimeTypes() { return this; }
    setIncludeFolders() { return this; }
    setSelectFolderEnabled() { return this; }
    setOwnedByMe() { return this; }
    setStarred() { return this; }
    setParent() { return this; }
    setLabel(l: string) { this.label = l; return this; }
  }
  class PickerBuilder {
    setAppId() { return this; }
    setOAuthToken() { return this; }
    setDeveloperKey() { return this; }
    setOrigin() { return this; }
    setTitle() { return this; }
    setMaxItems() { return this; }
    enableFeature() { return this; }
    addView(v: DocsView) { labels.push(v.label ?? '(none)'); return this; }
    setCallback(cb: (data: Record<string, unknown>) => void) { callback = cb; return this; }
    build() {
      if (opts.onShow === 'throw') throw new Error('picker failed');
      return {
        setVisible: () => {
          seen.referrer = referrerMeta()?.content ?? null;
          if (opts.onShow === 'pick') callback?.({ action: 'picked', docs: [{ id: 'f1', name: 'a.pdf', sizeBytes: 10, mimeType: 'application/pdf' }] });
          else callback?.({ action: 'cancel' });
        },
        dispose: () => undefined,
      };
    }
  }
  const ns = {
    DocsView,
    PickerBuilder,
    ViewId: { DOCS: 'docs' },
    Feature: { MULTISELECT_ENABLED: 'multi' },
    Action: { PICKED: 'picked', CANCEL: 'cancel' },
    Response: { ACTION: 'action', DOCUMENTS: 'docs' },
  } as unknown as GooglePickerNamespace;
  return { ns, labels, seen };
}

function referrerMeta(): HTMLMetaElement | null {
  return document.querySelector<HTMLMetaElement>('meta[name="referrer"]');
}

function pageMeta(content = 'no-referrer'): HTMLMetaElement {
  const m = document.createElement('meta');
  m.name = 'referrer';
  m.content = content;
  document.head.appendChild(m);
  return m;
}

const settings = { access_token: 't', api_key: 'k', app_id: '1', mime_types: ['application/pdf'], max_files: 10 };

describe('A4 — Google picker tab names', () => {
  it('names the four tabs Recent, My Drive, Shared with me, Starred (in that order)', async () => {
    const { ns, labels } = fakePicker();
    await expect(pickFromGoogleDrive(settings, async () => ns)).resolves.toBeNull();
    expect(labels).toEqual(['Recent', 'My Drive', 'Shared with me', 'Starred']);
    expect(labels).toEqual(Object.values(GOOGLE_PICKER_COPY.tabs));
  });
});

// SIGN-FREE-PARITY-1 A5 (LOCKED 1267b218) K-1/K-2 — Google checks the picker key's website from the
// Referer; the page sends none. While Google's picker is open the page sends the origin only
// (strict-origin), and `no-referrer` is back whenever the picker closes or fails.
describe('A5 — origin-only referer while Google\'s picker is open', () => {
  afterEach(() => {
    for (const m of document.head.querySelectorAll('meta[name="referrer"]')) m.remove();
  });

  it('is strict-origin while the picker shows, no-referrer after a cancel', async () => {
    pageMeta();
    const { ns, seen } = fakePicker({ onShow: 'cancel' });
    await expect(pickFromGoogleDrive(settings, async () => ns)).resolves.toBeNull();
    expect(seen.referrer).toBe('strict-origin');
    expect(referrerMeta()?.content).toBe('no-referrer');
  });

  it('is back to no-referrer after a pick', async () => {
    pageMeta();
    const { ns, seen } = fakePicker({ onShow: 'pick' });
    const files = await pickFromGoogleDrive(settings, async () => ns);
    expect(files).toHaveLength(1);
    expect(seen.referrer).toBe('strict-origin');
    expect(referrerMeta()?.content).toBe('no-referrer');
  });

  it('is back to no-referrer when Google\'s script fails to load', async () => {
    pageMeta();
    let during: string | null = null;
    const load = async (): Promise<GooglePickerNamespace> => {
      during = referrerMeta()?.content ?? null;
      throw new Error('load failed');
    };
    await expect(pickFromGoogleDrive(settings, load)).rejects.toThrow('load failed');
    expect(during).toBe('strict-origin');
    expect(referrerMeta()?.content).toBe('no-referrer');
  });

  it('is back to no-referrer when the picker fails to open', async () => {
    pageMeta();
    const { ns } = fakePicker({ onShow: 'throw' });
    await expect(pickFromGoogleDrive(settings, async () => ns)).rejects.toThrow('picker failed');
    expect(referrerMeta()?.content).toBe('no-referrer');
  });

  it('adds a missing meta tag and leaves it at no-referrer (removing it would keep strict-origin)', () => {
    expect(referrerMeta()).toBeNull();
    const restore = allowOriginReferrer();
    expect(referrerMeta()?.content).toBe('strict-origin');
    restore();
    expect(document.head.querySelectorAll('meta[name="referrer"]')).toHaveLength(1);
    expect(referrerMeta()?.content).toBe('no-referrer');
  });

  it('restores once only', () => {
    const m = pageMeta();
    const restore = allowOriginReferrer();
    restore();
    m.content = 'same-origin';
    restore();
    expect(m.content).toBe('same-origin');
  });
});

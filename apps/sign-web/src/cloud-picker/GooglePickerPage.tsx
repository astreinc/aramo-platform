import { GOOGLE_PICKER_COPY, googlePickerCodeOf, googlePickerResultUrl, type GooglePickerResult } from '@aramo/sign-client';
import { useEffect, useRef, useState } from 'react';

import { pickFromGoogleDrive, type GooglePickerSettings } from '../google-picker';

// SIGN-FREE-PARITY-1 A4 (LOCKED 1029237b) G-4 — Google's picker for the Aramo Sign app. The app
// opens this page in its in-app browser with a single-use, 5-minute code in the address
// fragment (#code=…; never sent in a request line). The page redeems the code once (no Sign
// session, no cookies), shows Google's picker, then hands the picked files back to the app at
// aramosign://cloud-storage/picked — file ids, names and sizes only, never a token. The app
// imports them through its own signed-in route.

export const REDEEM_PATH = '/v1/sign/sender/cloud-storage/google_drive/picker-session/redeem';

export async function redeemPickerCode(code: string, fetchFn: typeof fetch = fetch): Promise<GooglePickerSettings | { reason: string | null }> {
  let res: Response;
  try {
    res = await fetchFn(REDEEM_PATH, {
      method: 'POST',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ code }),
    });
  } catch {
    return { reason: null };
  }
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || body === null || typeof body['access_token'] !== 'string') {
    const details = (body?.['error'] as { details?: { reason?: unknown } } | undefined)?.details ?? (body?.['details'] as { reason?: unknown } | undefined);
    return { reason: typeof details?.reason === 'string' ? details.reason : null };
  }
  return body as unknown as GooglePickerSettings;
}

export function GooglePickerPage({
  hash = window.location.hash,
  redeem = redeemPickerCode,
  pick = pickFromGoogleDrive,
  go = (url: string) => window.location.replace(url),
}: {
  hash?: string;
  redeem?: (code: string) => Promise<GooglePickerSettings | { reason: string | null }>;
  pick?: (s: GooglePickerSettings) => ReturnType<typeof pickFromGoogleDrive>;
  go?: (url: string) => void;
}) {
  const [message, setMessage] = useState<string>(GOOGLE_PICKER_COPY.opening);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    // The code is read once and removed from the address, so a reload or a shared link can't reuse it.
    const code = googlePickerCodeOf(hash);
    try {
      window.history.replaceState(null, '', window.location.pathname);
    } catch {
      // Not critical: the code is single-use on the server anyway.
    }
    const finish = (r: GooglePickerResult) => {
      setMessage(r.status === 'failed' && r.reason === 'cloud_picker_link_expired' ? GOOGLE_PICKER_COPY.link_expired : r.status === 'failed' ? GOOGLE_PICKER_COPY.unavailable : GOOGLE_PICKER_COPY.returning);
      go(googlePickerResultUrl(r));
    };
    if (code === null) return finish({ status: 'failed', reason: 'cloud_picker_link_expired' });
    void (async () => {
      const s = await redeem(code);
      if (!('access_token' in s)) return finish({ status: 'failed', reason: s.reason });
      try {
        const files = await pick(s);
        finish(files === null ? { status: 'cancelled' } : { status: 'picked', files });
      } catch {
        finish({ status: 'failed', reason: null });
      }
    })();
  }, [hash, redeem, pick, go]);

  return (
    <main style={{ fontFamily: 'system-ui, -apple-system, sans-serif', padding: 24, textAlign: 'center', color: '#1f2328' }}>
      <h1 style={{ fontSize: 18, fontWeight: 600, margin: '24px 0 8px' }}>{GOOGLE_PICKER_COPY.page_title}</h1>
      <p role="status" style={{ fontSize: 15, color: '#59636e', margin: 0 }}>
        {message}
      </p>
    </main>
  );
}

import { GOOGLE_PICKER_APP_RETURN_URL, googlePickerResultOf } from '@aramo/sign-client';
import { render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { GooglePickerPage, REDEEM_PATH, redeemPickerCode } from './GooglePickerPage';

// SIGN-FREE-PARITY-1 A4 (LOCKED 1029237b) G-4 — the page hosting Google's picker for the app.

const CODE = 'C'.repeat(43);
const SETTINGS = { access_token: 'AT', api_key: 'K', app_id: '123', mime_types: ['application/pdf'], max_files: 10 };

describe('A4 — the hosted Google picker page', () => {
  it('redeems the code once, opens the picker, and hands the picked files back to the app (never the token)', async () => {
    const redeem = vi.fn(async () => SETTINGS);
    const pick = vi.fn(async () => [{ id: 'g1', name: 'Offer.pdf', size: 10, mime_type: 'application/pdf' }]);
    const go = vi.fn();
    render(<GooglePickerPage hash={`#code=${CODE}`} redeem={redeem} pick={pick} go={go} />);
    await waitFor(() => expect(go).toHaveBeenCalledTimes(1));
    expect(redeem).toHaveBeenCalledWith(CODE);
    expect(pick).toHaveBeenCalledWith(SETTINGS);
    const url = go.mock.calls[0]?.[0] as string;
    expect(url.startsWith(GOOGLE_PICKER_APP_RETURN_URL)).toBe(true);
    expect(url).not.toContain('AT');
    expect(googlePickerResultOf(url)).toEqual({ status: 'picked', files: [{ id: 'g1', name: 'Offer.pdf', size: 10, mime_type: 'application/pdf' }] });
  });

  it('closing the picker returns a cancel', async () => {
    const go = vi.fn();
    render(<GooglePickerPage hash={`#code=${CODE}`} redeem={async () => SETTINGS} pick={async () => null} go={go} />);
    await waitFor(() => expect(go).toHaveBeenCalled());
    expect(googlePickerResultOf(go.mock.calls[0]?.[0] as string)).toEqual({ status: 'cancelled' });
  });

  it('a missing or refused code returns a failure and says the link expired, without opening the picker', async () => {
    const go = vi.fn();
    const pick = vi.fn();
    render(<GooglePickerPage hash="" redeem={vi.fn()} pick={pick} go={go} />);
    await waitFor(() => expect(go).toHaveBeenCalled());
    expect(googlePickerResultOf(go.mock.calls[0]?.[0] as string)).toEqual({ status: 'failed', reason: 'cloud_picker_link_expired' });
    expect(pick).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('This link has expired');
  });

  it('the redeem call sends the code without cookies and reads the refusal reason', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ error: { code: 'NOT_FOUND', details: { reason: 'cloud_picker_link_expired' } } }), { status: 404 }));
    expect(await redeemPickerCode(CODE, fetchFn as never)).toEqual({ reason: 'cloud_picker_link_expired' });
    expect(fetchFn).toHaveBeenCalledWith(REDEEM_PATH, expect.objectContaining({ method: 'POST', credentials: 'omit', body: JSON.stringify({ code: CODE }) }));
    const ok = vi.fn(async () => new Response(JSON.stringify(SETTINGS), { status: 200 }));
    expect(await redeemPickerCode(CODE, ok as never)).toEqual(SETTINGS);
  });
});

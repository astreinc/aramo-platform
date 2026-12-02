// SIGN-REUSE-VALUES-1 (LOCKED 683e3565) — the app's signing page and the server's reuse_offer:
// the banner "Fill in from your last … (date)? Use / Start blank". Use records the choice (POST
// reuse-values) and fills the values, saved as you go through the per-field fill; the values stay
// editable and are marked until changed. Start blank only dismisses. No offer: no banner.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { REUSE_OFFER_COPY } from '@aramo/sign-client';

import { createGuestSigningClient } from '../../../api/guestSigningClient';
import { ServicesProvider } from '../../../app/ServicesContext';
import type { AppServices } from '../../../app/services';
import { ToastProvider } from '../../../components/Toast';
import { memoryKv, recordingFetch, SIGNING_TOKEN } from '../../../testing/fakes';
import { workspaceWith } from '../../inbox/__tests__/fixtures';
import { SigningFlow } from '../SigningFlow';
import { initialState, takeReuseValues, type SigningField } from '../signingMachine';

jest.mock('react-native-pdf', () => 'Pdf');
jest.mock('react-native-view-shot', () => ({ captureRef: jest.fn() }));
jest.setTimeout(30_000);

const BASE = 'https://sign.aramo.ai';
const PDF_B64 = Buffer.from(
  '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n' +
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj\ntrailer << /Root 1 0 R >>\nstartxref\n0\n%%EOF\n',
  'latin1',
).toString('base64');
const SOURCE = '22222222-2222-4222-8222-222222222222';

function wrap(children: ReactNode) {
  const { workspace } = workspaceWith(() => ({ status: 200, body: {} }));
  const services = { kv: memoryKv(), workspace } as unknown as AppServices;
  return (
    <ServicesProvider services={services}>
      <ToastProvider>{children}</ToastProvider>
    </ServicesProvider>
  );
}

const box = { document_id: 'doc-1', page_number: 0, x: 72, width: 200, height: 22, label: null };
const ADDR = { ...box, field_id: 'f-addr', field_key: 'addr', field_type: 'TEXT', y: 500, required: true, filled: false, value: null };
const CO = { ...box, field_id: 'f-co', field_key: 'co', field_type: 'TEXT', y: 400, required: false, filled: false, value: null };
const VALUES = [
  { field_id: 'f-addr', field_key: 'addr', value: '12 Main St' },
  { field_id: 'f-co', field_key: 'co', value: 'Northwind' },
];
const OFFER = { source_envelope_id: SOURCE, source_completed_at: '2026-11-12T15:00:00.000Z', template_name: 'Incorporation Checklist', values: VALUES };

async function open(reuse_offer: unknown, reuseStatus = 200) {
  const net = recordingFetch((req) => {
    if (req.url.endsWith('/disclosure-text'))
      return { status: 200, body: { disclosure_version: '1.0', text: 'T', text_sha256: 'c'.repeat(64), message: null } };
    if (req.url.endsWith('/signing/document'))
      return { status: 200, body: { documents: [{ document_id: 'doc-1', title: 'Incorporation Checklist', ordinal: 1 }], fields: [ADDR, CO], completed_by_others: [], reuse_offer, message: null } };
    if (req.url.endsWith('/signing/source')) return { status: 200, body: { source_base64: PDF_B64, content_type: 'application/pdf' } };
    if (req.url.endsWith('/signing/reuse-values'))
      return reuseStatus === 200
        ? { status: 200, body: { source_envelope_id: SOURCE, values: VALUES } }
        : { status: reuseStatus, body: { error: { code: 'NOT_FOUND', message: 'x', details: { reason: 'reuse_offer_unavailable' } } } };
    return { status: 200, body: {} };
  });
  const session = createGuestSigningClient({ baseUrl: BASE, fetch: net.fetch }).open(SIGNING_TOKEN);
  render(wrap(<SigningFlow session={session} signerName="" signedIn subject="Checklist" senderName="Northwind" onDone={jest.fn()} />));
  await waitFor(() => expect(screen.getByTestId('consent-check')).toBeTruthy(), { timeout: 15_000 });
  fireEvent.press(screen.getByTestId('consent-check'));
  fireEvent.press(screen.getByTestId('consent-continue'));
  await waitFor(() => expect(screen.getByTestId('field-f-addr')).toBeTruthy(), { timeout: 15_000 });
  return net;
}

const fills = (net: ReturnType<typeof recordingFetch>) =>
  net.calls.filter((c) => /\/fields\/[^/]+\/fill$/.test(c.url)).map((c) => ({ id: c.url.split('/').slice(-2)[0], value: c.body?.['value'] }));

it('shows the banner with the form name and date; nothing is sent before the signer chooses', async () => {
  const net = await open(OFFER);
  expect(screen.getByTestId('reuse-offer-banner')).toHaveTextContent('Fill in from your last Incorporation Checklist (12 Nov 2026)?', { exact: false });
  expect(screen.getByTestId('reuse-offer-use')).toHaveTextContent(REUSE_OFFER_COPY.use);
  expect(screen.getByTestId('reuse-offer-blank')).toHaveTextContent(REUSE_OFFER_COPY.start_blank);
  expect(net.calls.some((c) => c.url.endsWith('/reuse-values'))).toBe(false);
  expect(fills(net)).toEqual([]);
});

it('Use: records the choice, fills the values (saved as you go) and marks them; the banner goes', async () => {
  const net = await open(OFFER);
  await act(async () => {
    fireEvent.press(screen.getByTestId('reuse-offer-use'));
  });
  await waitFor(() => expect(fills(net)).toHaveLength(2), { timeout: 15_000 });
  expect(net.calls.find((c) => c.url.endsWith('/reuse-values'))?.body).toEqual({ source_envelope_id: SOURCE, token: SIGNING_TOKEN });
  expect(fills(net)).toEqual(expect.arrayContaining([{ id: 'f-addr', value: '12 Main St' }, { id: 'f-co', value: 'Northwind' }]));
  expect(screen.queryByTestId('reuse-offer-banner')).toBeNull();
  expect(screen.getByTestId('field-f-addr').props.accessibilityLabel).toContain(REUSE_OFFER_COPY.marked);
});

it('Start blank: the banner goes and nothing is sent', async () => {
  const net = await open(OFFER);
  fireEvent.press(screen.getByTestId('reuse-offer-blank'));
  await waitFor(() => expect(screen.queryByTestId('reuse-offer-banner')).toBeNull());
  expect(net.calls.some((c) => c.url.endsWith('/reuse-values'))).toBe(false);
  expect(fills(net)).toEqual([]);
});

it('the offer no longer stands (404): nothing filled', async () => {
  const net = await open(OFFER, 404);
  await act(async () => {
    fireEvent.press(screen.getByTestId('reuse-offer-use'));
  });
  await waitFor(() => expect(net.calls.some((c) => c.url.endsWith('/reuse-values'))).toBe(true));
  expect(fills(net)).toEqual([]);
});

it('no offer (an emailed link, a hosted session, a guest, nothing qualifies): no banner', async () => {
  await open(null);
  expect(screen.queryByTestId('reuse-offer-banner')).toBeNull();
});

describe('takeReuseValues', () => {
  const f = (over: Partial<SigningField> & { field_id: string }): SigningField =>
    ({ document_id: 'doc-1', page_number: 0, x: 1, y: 1, width: 10, height: 10, field_type: 'TEXT', required: false, filled: false, value: null, ...over }) as SigningField;

  it('fills only empty, editable, shown fields; never overwrites an answer', () => {
    const s0 = initialState([f({ field_id: 'a' }), f({ field_id: 'b', filled: true, value: 'mine' }), f({ field_id: 'c', sender_filled: true } as Partial<SigningField> & { field_id: string })]);
    const { state, filled } = takeReuseValues(s0, [
      { field_id: 'a', value: 'x' },
      { field_id: 'b', value: 'y' },
      { field_id: 'c', value: 'z' },
      { field_id: 'other', value: 'w' },
    ]);
    expect(filled).toEqual({ a: 'x' });
    expect(state.values['a']?.value).toBe('x');
    expect(state.values['b']?.value).toBe('mine');
  });

  it('a dependent is kept only when its trigger is answered', () => {
    const s0 = initialState([f({ field_id: 'box', field_type: 'CHECKBOX', field_key: 'co' }), f({ field_id: 'dep', field_key: 'more', condition: { trigger_key: 'co', when: 'checked' } })]);
    expect(takeReuseValues(s0, [{ field_id: 'dep', value: 'd' }]).filled).toEqual({});
    expect(takeReuseValues(s0, [{ field_id: 'box', value: 'true' }, { field_id: 'dep', value: 'd' }]).filled).toEqual({ box: 'true', dep: 'd' });
  });
});

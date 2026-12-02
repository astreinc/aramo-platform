// TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 7b, ruling L-5 — the app's signing page draws the
// values of recipients who have SIGNED (completed_by_others) read-only in the locked style; they
// are never this signer's fields (no target, not counted).
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { StyleSheet } from 'react-native';

import { createGuestSigningClient } from '../../../api/guestSigningClient';
import { ServicesProvider } from '../../../app/ServicesContext';
import type { AppServices } from '../../../app/services';
import { ToastProvider } from '../../../components/Toast';
import { memoryKv, recordingFetch, SIGNING_TOKEN } from '../../../testing/fakes';
import { workspaceWith } from '../../inbox/__tests__/fixtures';
import { SigningFlow } from '../SigningFlow';

jest.mock('react-native-pdf', () => 'Pdf');
jest.mock('react-native-view-shot', () => ({ captureRef: jest.fn() }));
jest.setTimeout(30_000);

const BASE = 'https://sign.aramo.ai';
const PDF_B64 = Buffer.from(
  '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n' +
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj\ntrailer << /Root 1 0 R >>\nstartxref\n0\n%%EOF\n',
  'latin1',
).toString('base64');

function wrap(children: ReactNode) {
  const { workspace } = workspaceWith(() => ({ status: 200, body: {} }));
  const services = { kv: memoryKv(), workspace } as unknown as AppServices;
  return (
    <ServicesProvider services={services}>
      <ToastProvider>{children}</ToastProvider>
    </ServicesProvider>
  );
}

const box = { document_id: 'doc-1', page_number: 0, x: 72, y: 500, width: 200, height: 22 };
const MINE = { ...box, field_id: 'mine', field_type: 'TEXT', required: true, filled: false, value: null, label: 'Your title' };
const OTHERS = [
  { ...box, field_id: 'o-text', field_type: 'TEXT', y: 400, value: 'Acme Corp', label: 'Company', font_size: null, options: null },
  { ...box, field_id: 'o-box', field_type: 'CHECKBOX', y: 300, width: 14, height: 14, value: 'true', label: 'Agree', font_size: null, options: null },
];

it('draws earlier signers’ values read-only; this signer’s own field stays the only target', async () => {
  const net = recordingFetch((req) => {
    if (req.url.endsWith('/disclosure-text'))
      return { status: 200, body: { disclosure_version: '1.0', text: 'T', text_sha256: 'c'.repeat(64), message: null } };
    if (req.url.endsWith('/signing/document'))
      return { status: 200, body: { documents: [{ document_id: 'doc-1', title: 'Offer', ordinal: 1 }], fields: [MINE], completed_by_others: OTHERS, message: null } };
    if (req.url.endsWith('/signing/source')) return { status: 200, body: { source_base64: PDF_B64, content_type: 'application/pdf' } };
    return { status: 200, body: {} };
  });
  const session = createGuestSigningClient({ baseUrl: BASE, fetch: net.fetch }).open(SIGNING_TOKEN);
  render(wrap(<SigningFlow session={session} signerName="" signedIn={false} subject="Offer" senderName="Northwind" onDone={jest.fn()} />));
  await waitFor(() => expect(screen.getByTestId('consent-check')).toBeTruthy(), { timeout: 15_000 });
  fireEvent.press(screen.getByTestId('consent-check'));
  fireEvent.press(screen.getByTestId('consent-continue'));
  await waitFor(() => expect(screen.getByTestId('completed-o-text')).toBeTruthy(), { timeout: 15_000 });

  const text = screen.getByTestId('completed-o-text');
  expect(text.props.accessibilityLabel).toBe('Company: Acme Corp, completed by another signer');
  expect(text).toHaveTextContent('Acme Corp');
  expect(StyleSheet.flatten(text.props.style)).toMatchObject({ borderWidth: 1, backgroundColor: 'rgba(255,255,255,0.6)' });
  expect(screen.getByTestId('completed-o-box')).toHaveTextContent('✓');
  // Never a target: no field button for them; this signer's field is.
  expect(screen.queryByTestId('field-o-text')).toBeNull();
  expect(screen.getByTestId('field-mine')).toBeTruthy();
});

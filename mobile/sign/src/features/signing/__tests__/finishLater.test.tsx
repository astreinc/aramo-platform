// FINISH-LATER-1 (LOCKED) — "Finish later" on the consent step, before "Decline to sign": it calls
// nothing on the server (no complete, decline or delegate) and hands back to the screen; it is
// absent when the screen does not offer it (the user's own Sign-now, an in-person session).
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { ReactNode } from 'react';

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

function wrap(children: ReactNode) {
  const { workspace } = workspaceWith(() => ({ status: 200, body: {} }));
  const services = { kv: memoryKv(), workspace } as unknown as AppServices;
  return (
    <ServicesProvider services={services}>
      <ToastProvider>{children}</ToastProvider>
    </ServicesProvider>
  );
}

function start(onFinishLater?: () => void) {
  const net = recordingFetch((req) =>
    req.url.endsWith('/disclosure-text')
      ? { status: 200, body: { disclosure_version: '1.0', text: 'You agree to sign electronically.', text_sha256: 'a'.repeat(64) } }
      : { status: 200, body: {} },
  );
  const session = createGuestSigningClient({ baseUrl: BASE, fetch: net.fetch }).open(SIGNING_TOKEN);
  render(
    wrap(
      <SigningFlow
        session={session}
        signerName=""
        signedIn={false}
        subject="Offer"
        onDone={jest.fn()}
        {...(onFinishLater ? { onFinishLater } : {})}
      />,
    ),
  );
  return net;
}

describe('FINISH-LATER-1 — app consent step', () => {
  it('shows Finish later before Decline and calls nothing that changes the envelope', async () => {
    const onFinishLater = jest.fn();
    const net = start(onFinishLater);
    await waitFor(() => expect(screen.getByTestId('consent-finish-later')).toBeTruthy(), { timeout: 15_000 });
    expect(screen.getByText('Finish later')).toBeTruthy();
    expect(screen.getByText('Decline to sign')).toBeTruthy();
    fireEvent.press(screen.getByTestId('consent-finish-later'));
    expect(onFinishLater).toHaveBeenCalledTimes(1);
    expect(net.calls.some((c) => /\/(complete|decline|delegate|disclosure)$/.test(c.url))).toBe(false);
  });

  it('is absent when the screen does not offer it', async () => {
    start();
    await waitFor(() => expect(screen.getByTestId('consent-continue')).toBeTruthy(), { timeout: 15_000 });
    expect(screen.queryByTestId('consent-finish-later')).toBeNull();
  });
});

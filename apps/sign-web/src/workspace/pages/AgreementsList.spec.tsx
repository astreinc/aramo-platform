import { NO_SENDER_ACTIONS, type SenderActionKey } from '@aramo/sign-client';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EnvelopeRow, InboxItem } from '../api';

// WEB-AGREEMENTS-1 (LOCKED) WA-3 — the web Envelopes list follows the app's Agreements model by
// the ONE shared rule: sent + received in one list, the shared filters (Completed = every
// finished envelope), counts, search (subject and recipients), received-row actions from the
// server's `actions`, and old ?tab= links mapped to the shared filters.

const list = vi.fn();
const inboxList = vi.fn();
const removeFromInbox = vi.fn();
const del = vi.fn();
vi.mock('../api', async (orig) => {
  const mod = await orig<typeof import('../api')>();
  return {
    ...mod,
    senderApi: { ...mod.senderApi, list: (...a: unknown[]) => list(...a), deleteEnvelope: (...a: unknown[]) => del(...a) },
    inboxApi: { ...mod.inboxApi, list: (...a: unknown[]) => inboxList(...a), removeFromInbox: (...a: unknown[]) => removeFromInbox(...a) },
  };
});
const toast = vi.fn();
vi.mock('../workspace', () => ({
  useWorkspace: () => ({ base: '/sign', ctx: { can_send: true }, toast, refreshCounts: vi.fn() }),
}));

import { AgreementsList } from './AgreementsList';

const RECENT = new Date(Date.now() - 2 * 86_400_000).toISOString();
const acts = (...keys: SenderActionKey[]) => ({ ...NO_SENDER_ACTIONS, ...Object.fromEntries(keys.map((k) => [k, true])) });

function sent(id: string, status: EnvelopeRow['status'], over: Partial<EnvelopeRow> = {}): EnvelopeRow {
  return {
    id,
    subject: `Sent ${id}`,
    status,
    created_at: RECENT,
    sent_at: RECENT,
    completed_at: status === 'COMPLETED' ? RECENT : null,
    last_activity_at: RECENT,
    document_count: 1,
    recipients: [{ id: `p-${id}`, name: 'Raju Kumar', email: 'raju@example.com', status: status === 'COMPLETED' ? 'SIGNED' : 'PENDING', recipient_kind: 'SIGNER' }],
    ...over,
  };
}
function recv(id: string, envelope_status: InboxItem['envelope_status'], over: Partial<InboxItem> = {}): InboxItem {
  return {
    id,
    subject: `Received ${id}`,
    from: 'Acme',
    envelope_status,
    my_status: 'PENDING',
    sent_at: RECENT,
    expires_at: null,
    completed_at: envelope_status === 'COMPLETED' ? RECENT : null,
    signed_at: null,
    can_sign: false,
    can_download: envelope_status === 'COMPLETED',
    actions: { sign: false, download: envelope_status === 'COMPLETED', delete: true, restore: false, report: false },
    ...over,
  };
}

function show(path = '/sign/envelopes') {
  render(
    <MemoryRouter initialEntries={[path]}>
      <AgreementsList />
    </MemoryRouter>,
  );
}

function stub() {
  list.mockResolvedValue({
    items: [sent('s1', 'COMPLETED', { actions: acts('delete', 'download') }), sent('s2', 'SENT'), sent('s3', 'DECLINED'), sent('s4', 'VOIDED')],
    counts: {},
  });
  inboxList.mockResolvedValue({
    waiting: [recv('r1', 'SENT', { can_sign: true, actions: { sign: true, download: false, delete: true, restore: false, report: false } })],
    completed: [recv('r2', 'COMPLETED')],
    other: [],
  });
}

afterEach(() => vi.clearAllMocks());

describe('Envelopes = Agreements (WEB-AGREEMENTS-1)', () => {
  it('lists sent AND received in one list, loads both, with the shared chips and counts', async () => {
    stub();
    show();
    expect(await screen.findByTestId('agreement-row-r:r2')).toBeInTheDocument();
    expect(screen.getByTestId('agreement-row-s:s1')).toBeInTheDocument();
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ tab: 'all' }));
    expect(inboxList).toHaveBeenCalled();
    expect(screen.getByTestId('received-tag-r:r2')).toHaveTextContent('Received');
    expect(screen.getByTestId('agreements-tab-done')).toHaveTextContent('Completed');
    // Completed = every finished envelope, sent and received: s1 (completed), s3 (declined), s4 (voided), r2.
    expect(within(screen.getByTestId('agreements-tab-done')).getByText('4')).toBeInTheDocument();
    expect(within(screen.getByTestId('agreements-tab-needs_me')).getByText('1')).toBeInTheDocument();
    expect(screen.getByTestId('agreements-count')).toHaveTextContent('6 agreements');
  });

  it('?tab=done (and the old ?tab=completed link) shows every finished envelope', async () => {
    for (const tab of ['done', 'completed']) {
      stub();
      const { unmount } = render(
        <MemoryRouter initialEntries={[`/sign/envelopes?tab=${tab}`]}>
          <AgreementsList />
        </MemoryRouter>,
      );
      expect(await screen.findByTestId('agreement-row-r:r2')).toBeInTheDocument();
      for (const key of ['s:s1', 's:s3', 's:s4']) expect(screen.getByTestId(`agreement-row-${key}`)).toBeInTheDocument();
      expect(screen.queryByTestId('agreement-row-s:s2')).toBeNull();
      expect(screen.queryByTestId('agreement-row-r:r1')).toBeNull();
      unmount();
    }
  });

  // UAT Ap-506 (PO 2026-12-09, option a) — the dashboard card and the old follow-up link open
  // "Declined or expired" only.
  it('?tab=declined_expired (and the old follow_up link) shows only declined and expired envelopes', async () => {
    for (const tab of ['declined_expired', 'follow_up']) {
      stub();
      const { unmount } = render(
        <MemoryRouter initialEntries={[`/sign/envelopes?tab=${tab}`]}>
          <AgreementsList />
        </MemoryRouter>,
      );
      expect(await screen.findByTestId('agreement-row-s:s3')).toBeInTheDocument();
      for (const key of ['s:s1', 's:s2', 's:s4', 'r:r1', 'r:r2']) expect(screen.queryByTestId(`agreement-row-${key}`)).toBeNull();
      expect(screen.getByRole('link', { name: /Declined or expired/ })).toHaveAttribute('aria-current', 'page');
      unmount();
    }
  });

  it('search matches the subject and a sent envelope\'s recipients', async () => {
    stub();
    show('/sign/envelopes?q=raju');
    expect(await screen.findByTestId('agreement-row-s:s1')).toBeInTheDocument();
    expect(screen.queryByTestId('agreement-row-r:r2')).toBeNull();
  });

  it('a received row has the inbox actions the server allows (Sign, Signed copy, Delete from my inbox)', async () => {
    stub();
    removeFromInbox.mockResolvedValue({ removed: true });
    show();
    expect(await screen.findByTestId('received-sign-r1')).toBeInTheDocument();
    expect(screen.getByTestId('needs-you-r:r1')).toHaveTextContent('Needs your signature');
    expect(screen.queryByTestId('received-copy-r1')).toBeNull();
    expect(screen.getByTestId('received-copy-r2')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('received-delete-r2'));
    await waitFor(() => expect(removeFromInbox).toHaveBeenCalledWith('r2'));
    await waitFor(() => expect(inboxList).toHaveBeenCalledTimes(2));
  });

  it('a sent row keeps its actions: Delete confirms first', async () => {
    stub();
    del.mockResolvedValue({ deleted: true });
    show();
    fireEvent.click(await screen.findByTestId('delete-s1'));
    fireEvent.click(await screen.findByTestId('confirm-envelope-action'));
    await waitFor(() => expect(del).toHaveBeenCalledWith('s1'));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Moved to Deleted'));
  });

  // WEB-DELETED-1 A2 (UAT DEL-05) — another application's envelope: Delete disabled with the reason.
  it('an expired envelope sent from Aramo ATS shows a disabled Delete with the reason', async () => {
    list.mockResolvedValue({ items: [sent('a1', 'EXPIRED', { source_application: 'aramo-ats', actions: acts() })], counts: {} });
    inboxList.mockResolvedValue({ waiting: [], completed: [], other: [] });
    show('/sign/envelopes?tab=done');
    const btn = await screen.findByTestId('delete-disabled-a1');
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute('title', 'Sent from Aramo ATS. Delete it in Aramo ATS.');
    expect(screen.queryByTestId('delete-a1')).toBeNull();
  });

  it('an empty filter says so with the shared empty state', async () => {
    list.mockResolvedValue({ items: [], counts: {} });
    inboxList.mockResolvedValue({ waiting: [], completed: [], other: [] });
    show('/sign/envelopes?tab=drafts');
    expect(await screen.findByTestId('agreements-empty')).toHaveTextContent('No drafts');
  });
});

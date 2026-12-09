import { ApiError } from '@aramo/fe-foundation';
import { NO_SENDER_ACTIONS, type SenderActionKey } from '@aramo/sign-client';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EnvelopeRow } from '../api';

// Retention and Purge (DocuSign parity) — Delete moves a terminal envelope to this
// organization's Deleted folder (after a confirm); the Deleted folder lists them with Restore;
// a scheduled or executed purge shows as a tag.

const list = vi.fn();
const del = vi.fn();
const restore = vi.fn();
const delDraft = vi.fn();
const detail = vi.fn();
const selfSign = vi.fn();
const navigate = vi.fn();
const inboxSign = vi.fn();
const inboxDeleted = vi.fn(async () => ({ waiting: [], completed: [], other: [] }));
const returnToInbox = vi.fn();
vi.mock('react-router-dom', async (orig) => {
  const mod = await orig<typeof import('react-router-dom')>();
  return { ...mod, useNavigate: () => navigate };
});
vi.mock('../api', async (orig) => {
  const mod = await orig<typeof import('../api')>();
  return {
    ...mod,
    senderApi: {
      ...mod.senderApi,
      list: (...a: unknown[]) => list(...a),
      deleteEnvelope: (...a: unknown[]) => del(...a),
      restoreEnvelope: (...a: unknown[]) => restore(...a),
      deleteDraft: (...a: unknown[]) => delDraft(...a),
      detail: (...a: unknown[]) => detail(...a),
      selfSignSession: (...a: unknown[]) => selfSign(...a),
    },
    inboxApi: {
      ...mod.inboxApi,
      sign: (...a: unknown[]) => inboxSign(...a),
      deleted: (...a: unknown[]) => inboxDeleted(...(a as [])),
      returnToInbox: (...a: unknown[]) => returnToInbox(...a),
    },
  };
});
const toast = vi.fn();
vi.mock('../workspace', () => ({
  useWorkspace: () => ({ base: '/sign', ctx: { can_send: true }, toast, refreshCounts: vi.fn() }),
}));

import { EnvelopeList } from './EnvelopeList';

// C3 — the row's server-sent actions (anything not named is false).
const acts = (...keys: SenderActionKey[]) => ({ ...NO_SENDER_ACTIONS, ...Object.fromEntries(keys.map((k) => [k, true])) });

function row(id: string, over: Partial<EnvelopeRow> = {}): EnvelopeRow {
  return {
    id, subject: `Agreement ${id}`, status: 'COMPLETED', created_at: '2026-10-01T00:00:00Z', sent_at: '2026-10-01T00:00:00Z', completed_at: '2026-10-02T00:00:00Z',
    last_activity_at: '2026-10-02T00:00:00Z', document_count: 1, recipients: [], ...over,
  };
}
function show(folder?: 'deleted') {
  render(
    <MemoryRouter>
      <EnvelopeList {...(folder !== undefined ? { folder } : {})} />
    </MemoryRouter>,
  );
}

afterEach(() => vi.clearAllMocks());

describe('Envelope list — Deleted folder', () => {
  it('offers Delete only where the server allows it and confirms before moving one to Deleted', async () => {
    list.mockResolvedValue({ items: [row('a', { actions: acts('delete', 'download') }), row('b', { status: 'IN_PROGRESS', completed_at: null, actions: acts('void') })], counts: { COMPLETED: 1, IN_PROGRESS: 1 } });
    del.mockResolvedValue({ deleted: true });
    show();
    expect(await screen.findByTestId('delete-a')).toBeInTheDocument();
    expect(screen.queryByTestId('delete-b')).toBeNull();
    // An open envelope the caller may change shows Delete disabled with the reason (UAT DEL-09).
    expect(screen.getByTestId('delete-disabled-b')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('delete-a'));
    expect(await screen.findByText(/hidden for your organization only/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('confirm-envelope-action'));
    await waitFor(() => expect(del).toHaveBeenCalledWith('a'));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Moved to Deleted'));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  });

  it('a draft gets the trash icon: confirm, then it is deleted outright (not moved to Deleted)', async () => {
    list.mockResolvedValue({
      items: [
        row('f', { status: 'DRAFT', sent_at: null, completed_at: null, actions: acts('edit', 'send', 'delete_draft') }),
        row('g', { status: 'DRAFT', sent_at: null, completed_at: null, source_application: 'aramo-ats', actions: acts() }),
      ],
      counts: { DRAFT: 2 },
    });
    delDraft.mockResolvedValue(undefined);
    show();
    const icon = await screen.findByTestId('delete-draft-f');
    expect(icon).toHaveAccessibleName('Delete draft Agreement f');
    expect(screen.queryByTestId('delete-f')).toBeNull();
    // A draft owned by another application is not deleted from here.
    expect(screen.queryByTestId('delete-draft-g')).toBeNull();
    fireEvent.click(icon);
    expect(await screen.findByText(/removed permanently/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('confirm-envelope-action'));
    await waitFor(() => expect(delDraft).toHaveBeenCalledWith('f'));
    expect(del).not.toHaveBeenCalled();
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Draft deleted'));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  });

  it('lists the Deleted folder with Restore, and never offers Restore after a purge ran', async () => {
    list.mockResolvedValue({
      items: [row('c', { actions: acts('restore', 'download') }), row('d', { purge: { state: 'EXECUTED', level: 'DOCUMENTS', due_at: null, executed_at: '2026-10-30T00:00:00Z' } })],
      counts: { COMPLETED: 2 },
    });
    restore.mockResolvedValue({ restored: true });
    show('deleted');
    expect(await screen.findByRole('heading', { name: 'Deleted' })).toBeInTheDocument();
    await waitFor(() => expect(list).toHaveBeenCalledWith(expect.objectContaining({ folder: 'deleted' })));
    expect(await screen.findByTestId('restore-c')).toBeInTheDocument();
    expect(screen.queryByTestId('restore-d')).toBeNull();
    expect(screen.queryByTestId('delete-c')).toBeNull();
    expect(screen.getByText('Purged')).toBeInTheDocument();
    // WEB-DELETED-1 A1-1 (UAT DEL-03, web = app) — Restore acts at once, no prompt.
    fireEvent.click(screen.getByTestId('restore-c'));
    await waitFor(() => expect(restore).toHaveBeenCalledWith('c'));
    expect(screen.queryByTestId('confirm-envelope-action')).toBeNull();
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Envelope restored'));
    // A1-2 — the footer counts what Deleted shows, not the whole list.
    expect(screen.getByText('2 envelopes')).toBeInTheDocument();
  });

  // WEB-DELETED-1 WD-1 (UAT DEL-02 / DEL-06) — two groups, as in the app.
  it('Deleted shows "Sent by me" (the sent list) and "Received" (removed inbox items with Restore)', async () => {
    list.mockResolvedValue({ items: [row('c', { actions: acts('restore') })], counts: { COMPLETED: 1 } });
    const recv = { id: 'r1', source: 'bound', subject: 'Offer from Acme', from: 'Acme', envelope_status: 'COMPLETED', my_status: 'SIGNED', sent_at: null, expires_at: null, completed_at: null, signed_at: null, can_sign: false, can_download: true, actions: { sign: false, download: true, delete: false, restore: true, report: false } };
    const gone = { ...recv, id: 'r2', subject: 'No restore', actions: { ...recv.actions, restore: false } };
    inboxDeleted.mockResolvedValueOnce({ waiting: [], completed: [recv], other: [gone] }).mockResolvedValue({ waiting: [], completed: [], other: [gone] });
    returnToInbox.mockResolvedValue({ restored: true });
    show('deleted');
    expect(await screen.findByTestId('deleted-sent-heading')).toHaveTextContent('Sent by me');
    expect(await screen.findByTestId('restore-c')).toBeInTheDocument();
    // UAT 2026-12-09 — no status tabs on Deleted (they were only "hidden", which CSS overrode,
    // and led to the Envelopes page's Completed tab).
    expect(screen.queryByRole('navigation', { name: 'Envelope status', hidden: true })).toBeNull();
    expect(screen.queryByRole('link', { name: /declined or expired/i, hidden: true })).toBeNull();
    const received = await screen.findByTestId('deleted-received');
    expect(received).toHaveTextContent('Received');
    expect(received).toHaveTextContent('Envelopes you deleted from your inbox. Restore brings one back.');
    expect(await screen.findByTestId('deleted-received-row-r1')).toHaveTextContent('Offer from Acme');
    // Restore only where the server allows it.
    expect(screen.queryByTestId('deleted-received-restore-r2')).toBeNull();
    fireEvent.click(screen.getByTestId('deleted-received-restore-r1'));
    await waitFor(() => expect(returnToInbox).toHaveBeenCalledWith('r1'));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Restored to your inbox'));
    // The list reloads: the restored item has left Deleted.
    await waitFor(() => expect(screen.queryByTestId('deleted-received-row-r1')).toBeNull());
  });

  it('the envelope list (not Deleted) shows no Received group', async () => {
    list.mockResolvedValue({ items: [row('e')], counts: { COMPLETED: 1 } });
    show();
    expect(await screen.findByTestId('envelope-row-e')).toBeInTheDocument();
    expect(screen.queryByTestId('deleted-received')).toBeNull();
    expect(inboxDeleted).not.toHaveBeenCalled();
  });

  it('C3 — a row without server actions (older server) offers no action at all', async () => {
    list.mockResolvedValue({ items: [row('h'), row('i', { status: 'DRAFT', sent_at: null, completed_at: null })], counts: { COMPLETED: 1, DRAFT: 1 } });
    show();
    expect(await screen.findByTestId('envelope-row-h')).toBeInTheDocument();
    for (const id of ['delete-h', 'delete-draft-i', 'delete-disabled-h', 'sign-h', 'restore-h']) expect(screen.queryByTestId(id)).toBeNull();
    // The draft opens the read-only detail, not the editor.
    expect(screen.getByRole('link', { name: 'Agreement i' })).toHaveAttribute('href', '/sign/envelopes/i');
  });

  it('tags an envelope whose purge is scheduled', async () => {
    list.mockResolvedValue({ items: [row('e', { purge: { state: 'QUEUED', level: 'DOCUMENTS', due_at: '2026-11-14T00:00:00Z', executed_at: null } })], counts: { COMPLETED: 1 } });
    show();
    expect(await screen.findByTestId('purge-tag')).toHaveTextContent('Purge scheduled');
  });
});

// W2 (A3.5, A5 rows 1, 2, 5) — "Waiting for you" when only the sender's own step remains.
describe('Envelope list — Waiting for you', () => {
  const open = (id: string, over: Partial<EnvelopeRow> = {}) => row(id, { status: 'SENT', completed_at: null, ...over });

  it('labels an awaiting_you envelope "Waiting for you" with Sign; others keep their status (rows 1, 5)', async () => {
    list.mockResolvedValue({ items: [open('me', { awaiting_you: true, actions: acts('sign') }), open('them', { awaiting_you: false }), open('old')], counts: { SENT: 3 } });
    show();
    expect(await screen.findByTestId('awaiting-you-me')).toHaveTextContent('Waiting for you');
    expect(screen.getByTestId('sign-me')).toBeInTheDocument();
    for (const id of ['them', 'old']) {
      expect(screen.queryByTestId(`awaiting-you-${id}`)).toBeNull();
      expect(screen.queryByTestId(`sign-${id}`)).toBeNull();
    }
    expect(screen.getAllByTestId('status-pill').map((p) => p.textContent)).toEqual(['Sent', 'Sent']);
  });

  it('Sign opens the server’s my_inbox_item_id through inbox signing (rows 1, 2)', async () => {
    list.mockResolvedValue({ items: [open('me', { awaiting_you: true, my_inbox_item_id: 'opaque-handle-1', actions: acts('sign') })], counts: { SENT: 1 } });
    inboxSign.mockResolvedValue({ signing_url: 'https://sign.example/s/tok-i', expires_at: '2026-11-03T01:00:00Z' });
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    show();
    fireEvent.click(await screen.findByTestId('sign-me'));
    await waitFor(() => expect(inboxSign).toHaveBeenCalledWith('opaque-handle-1'));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://sign.example/s/tok-i'));
    expect(detail).not.toHaveBeenCalled();
    expect(selfSign).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  // LIST-SELF-SIGN-1 (UAT 2026-11-27) — a "Sign a document" envelope left before signing has no
  // live emailed link: the inbox path is refused (session_revoked), so a self-sign session comes first.
  it('a self-sign envelope resumes with a self-sign session even when an inbox item is named', async () => {
    list.mockResolvedValue({ items: [open('me', { awaiting_you: true, can_self_sign_now: true, my_inbox_item_id: 'opaque-handle-1', actions: acts('sign') })], counts: { SENT: 1 } });
    selfSign.mockResolvedValue({ session_origin: 'SELF', signer_id: 'r-me', token: 'tok-self', expires_at: '2026-11-03T01:00:00Z' });
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    show();
    fireEvent.click(await screen.findByTestId('sign-me'));
    await waitFor(() => expect(selfSign).toHaveBeenCalledWith('me'));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/s/tok-self'));
    expect(inboxSign).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('a changed inbox item says so and opens the inbox', async () => {
    list.mockResolvedValue({ items: [open('me', { awaiting_you: true, my_inbox_item_id: 'stale', actions: acts('sign') })], counts: { SENT: 1 } });
    inboxSign.mockRejectedValue(new ApiError(404, 'Not in your inbox', 'NOT_FOUND', { reason: 'inbox_item_not_found' }));
    show();
    fireEvent.click(await screen.findByTestId('sign-me'));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('This item changed. Showing your latest inbox.'));
    expect(navigate).toHaveBeenCalledWith('/sign/inbox');
  });

  it('without my_inbox_item_id, Sign opens a self-sign session; the server picks the recipient bound to the sender (row 2)', async () => {
    list.mockResolvedValue({ items: [open('me', { awaiting_you: true, actions: acts('sign') })], counts: { SENT: 1 } });
    selfSign.mockResolvedValue({ session_origin: 'SELF', signer_id: 'r-me', token: 'tok-1', expires_at: '2026-11-03T01:00:00Z' });
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    show();
    fireEvent.click(await screen.findByTestId('sign-me'));
    await waitFor(() => expect(selfSign).toHaveBeenCalledWith('me'));
    expect(detail).not.toHaveBeenCalled();
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/s/tok-1'));
    expect(navigate).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('A2 SGN-1 — Sign and Delete sit in one no-wrap actions row with a gap', async () => {
    list.mockResolvedValue({ items: [open('me', { awaiting_you: true, actions: acts('sign', 'void') })], counts: { SENT: 1 } });
    show();
    const rowActions = await screen.findByTestId('row-actions-me');
    expect(rowActions).toContainElement(screen.getByTestId('sign-me'));
    expect(rowActions).toContainElement(screen.getByTestId('delete-disabled-me'));
    expect(rowActions.style.display).toBe('inline-flex');
    expect(rowActions.style.flexWrap).toBe('nowrap');
    expect(rowActions.style.gap).toBe('8px');
    expect((rowActions.parentElement as HTMLElement).style.whiteSpace).toBe('nowrap');
  });

  it('A2 SGN-2/SGN-3 — a refused Sign says why and reloads the list, so the stale Sign goes away', async () => {
    list
      .mockResolvedValueOnce({ items: [open('me', { awaiting_you: true, actions: acts('sign') })], counts: { SENT: 1 } })
      .mockResolvedValue({ items: [open('me', { awaiting_you: true, actions: acts() })], counts: { SENT: 1 } });
    selfSign.mockRejectedValue(new ApiError(409, 'This document can no longer be signed', 'ENVELOPE_ILLEGAL_TRANSITION', { reason: 'envelope_not_signable' }));
    show();
    fireEvent.click(await screen.findByTestId('sign-me'));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('This envelope can’t be signed any more.'));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('sign-me')).toBeNull());
    expect(navigate).not.toHaveBeenCalled();
  });

  it('C3 — awaiting_you without the server’s actions.sign shows the label but no Sign (row 1)', async () => {
    list.mockResolvedValue({ items: [open('me', { awaiting_you: true, my_inbox_item_id: null })], counts: { SENT: 1 } });
    show();
    expect(await screen.findByTestId('awaiting-you-me')).toHaveTextContent('Waiting for you');
    expect(screen.queryByTestId('sign-me')).toBeNull();
    expect(selfSign).not.toHaveBeenCalled();
  });
});

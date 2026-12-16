import { NO_SENDER_ACTIONS, type SenderActionKey } from '@aramo/sign-client';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgreementsPage, EnvelopeRow, InboxItem } from '../api';

// LIST-MODEL-1 (Directive v1.0 LOCKED 2026-12-10) LM-3 — the ONE web Agreements list: one server
// page (GET /v1/sign/sender/agreements) per URL state; the filter bar (Status, Quick views, Date,
// Sender, Folders, Filters), removable chips and Clear all; columns, the row "⋮" menu and bulk
// select; Deleted with its two groups; paging. The page filters nothing itself.

const agreements = vi.fn();
const removeFromInbox = vi.fn();
const returnToInbox = vi.fn();
const inboxSign = vi.fn();
const del = vi.fn();
const delDraft = vi.fn();
const restoreEnvelope = vi.fn();
const selfSignSession = vi.fn();
const executed = vi.fn();
vi.mock('../api', async (orig) => {
  const mod = await orig<typeof import('../api')>();
  return {
    ...mod,
    senderApi: {
      ...mod.senderApi,
      agreements: (...a: unknown[]) => agreements(...a),
      deleteEnvelope: (...a: unknown[]) => del(...a),
      deleteDraft: (...a: unknown[]) => delDraft(...a),
      restoreEnvelope: (...a: unknown[]) => restoreEnvelope(...a),
      selfSignSession: (...a: unknown[]) => selfSignSession(...a),
      executed: (...a: unknown[]) => executed(...a),
    },
    inboxApi: {
      ...mod.inboxApi,
      removeFromInbox: (...a: unknown[]) => removeFromInbox(...a),
      returnToInbox: (...a: unknown[]) => returnToInbox(...a),
      sign: (...a: unknown[]) => inboxSign(...a),
    },
  };
});
vi.mock('../folders-api', async (orig) => {
  const mod = await orig<typeof import('../folders-api')>();
  return {
    ...mod,
    foldersApi: { ...mod.foldersApi, list: async () => ({ items: [{ id: 'f1', name: 'Leases', item_count: 1 }], limit: 50, name_max: 60, can_create: true }), moveEnvelope: vi.fn(async () => ({})), moveInboxItem: vi.fn(async () => ({})) },
  };
});
const toast = vi.fn();
let readAll = false;
vi.mock('../workspace', () => ({
  useWorkspace: () => ({ base: '/sign', ctx: { can_send: true, workspace: 'sign', permissions: { read: true, create: true, send: true, read_all: readAll } }, toast, refreshCounts: vi.fn() }),
}));

import { AgreementsList } from './AgreementsList';

const AT = '2026-12-08T10:00:00.000Z';
const acts = (...keys: SenderActionKey[]) => ({ ...NO_SENDER_ACTIONS, ...Object.fromEntries(keys.map((k) => [k, true])) });

function sent(id: string, status: EnvelopeRow['status'], over: Partial<EnvelopeRow> & Record<string, unknown> = {}): EnvelopeRow {
  return {
    id,
    subject: `Sent ${id}`,
    status,
    created_at: AT,
    sent_at: AT,
    completed_at: status === 'COMPLETED' ? AT : null,
    last_activity_at: AT,
    document_count: 1,
    recipients: [{ id: `p-${id}`, name: 'Raju Kumar', email: 'raju@example.com', status: status === 'COMPLETED' ? 'SIGNED' : 'PENDING', recipient_kind: 'SIGNER' }],
    ...over,
  } as EnvelopeRow;
}
function recv(id: string, envelope_status: InboxItem['envelope_status'], over: Partial<InboxItem> = {}): InboxItem {
  return {
    id,
    subject: `Received ${id}`,
    from: 'Acme',
    envelope_status,
    my_status: 'PENDING',
    sent_at: AT,
    expires_at: null,
    completed_at: envelope_status === 'COMPLETED' ? AT : null,
    signed_at: null,
    can_sign: false,
    can_download: envelope_status === 'COMPLETED',
    actions: { sign: false, download: envelope_status === 'COMPLETED', delete: true, restore: false, report: false },
    ...over,
  };
}
const S = (e: EnvelopeRow) => ({ kind: 'sent' as const, key: `s:${e.id}`, subject: e.subject, status: e.status, activity_at: AT, item: e });
const R = (i: InboxItem) => ({ kind: 'received' as const, key: `r:${i.id}`, subject: i.subject, status: i.envelope_status, activity_at: AT, item: i });
function page(items: AgreementsPage['items'], over: Partial<AgreementsPage> = {}): AgreementsPage {
  return { items, next_cursor: null, total: items.length, counts: { all: items.length, drafts: 0, in_progress: 0, completed: 0 }, senders: [], ...over };
}

let location = '';
function Where() {
  const l = useLocation();
  location = `${l.pathname}${l.search}`;
  return null;
}
function show(path = '/sign/envelopes', props: Parameters<typeof AgreementsList>[0] = {}) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="*" element={<AgreementsList {...props} />} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );
}
/** The URL parameters of the last server call. */
const lastParams = () => Object.fromEntries((agreements.mock.calls.at(-1)?.[0] ?? []) as Array<[string, string]>);

function stub() {
  agreements.mockResolvedValue(
    page([
      R(recv('r1', 'SENT', { can_sign: true, actions: { sign: true, download: false, delete: true, restore: false, report: false } })),
      S(sent('s1', 'COMPLETED', { actions: acts('delete', 'download'), folder_id: 'f1' })),
      R(recv('r2', 'COMPLETED')),
      S(sent('s2', 'SENT')),
    ]),
  );
}

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  readAll = false;
});

describe('Agreements — one server page per URL state', () => {
  it('shows the server rows in its order: name with From / To, status, last change, folder', async () => {
    stub();
    show();
    expect(await screen.findByTestId('agreement-row-r:r1')).toBeInTheDocument();
    expect(lastParams()).toEqual({});
    expect(screen.getAllByTestId(/^agreement-row-/).map((r) => r.dataset['testid'])).toEqual(['agreement-row-r:r1', 'agreement-row-s:s1', 'agreement-row-r:r2', 'agreement-row-s:s2']);
    expect(screen.getByTestId('agreement-party-r:r1')).toHaveTextContent('From: Acme');
    expect(screen.getByTestId('agreement-party-s:s1')).toHaveTextContent('To: Raju Kumar');
    expect(screen.getByTestId('received-tag-r:r1')).toHaveTextContent('Received');
    expect(within(screen.getByTestId('agreement-row-s:s1')).getByText('Leases')).toBeInTheDocument();
    expect(screen.getByTestId('agreements-count')).toHaveTextContent('1–4 of 4');
    expect(screen.getByTestId('agreements-title')).toHaveTextContent('Agreements');
    // The default date shows as a removable chip ("Date: Last 6 months ×").
    expect(screen.getByTestId('chip-date')).toHaveTextContent('Date: Last 6 months');
  });

  it('old ?tab= links ask the server for the new layers (Ap-506: Declined + Expired)', async () => {
    stub();
    show('/sign/envelopes?tab=declined_expired');
    await screen.findByTestId('agreement-row-r:r1');
    expect(lastParams()).toEqual({ status: 'DECLINED,EXPIRED' });
    expect(screen.getByTestId('chip-status')).toHaveTextContent('Status: Declined, Expired');
  });

  it('a view from the menu: its title, and the server reads it', async () => {
    stub();
    show('/sign/envelopes?view=in_progress');
    await screen.findByTestId('agreement-row-r:r1');
    expect(lastParams()).toEqual({ view: 'in_progress' });
    expect(screen.getByTestId('agreements-title')).toHaveTextContent('In progress');
  });

  it('the server’s empty answer reads as the view’s empty state, or "No matches" when filtered', async () => {
    agreements.mockResolvedValue(page([]));
    const { unmount } = show('/sign/envelopes?view=drafts');
    expect(await screen.findByTestId('agreements-empty')).toHaveTextContent('No drafts');
    unmount();
    show('/sign/envelopes?view=drafts&q=nda');
    expect(await screen.findByTestId('agreements-empty')).toHaveTextContent('No matches');
  });
});

describe('the filter bar, chips and Clear all', () => {
  it('Status: pick several, Apply; Cancel changes nothing; the filter offers only the view’s statuses', async () => {
    stub();
    show();
    await screen.findByTestId('agreement-row-r:r1');
    fireEvent.click(screen.getByTestId('filter-status'));
    fireEvent.click(screen.getByTestId('status-option-DECLINED'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(location).toBe('/sign/envelopes');
    fireEvent.click(screen.getByTestId('filter-status'));
    fireEvent.click(screen.getByTestId('status-option-DECLINED'));
    fireEvent.click(screen.getByTestId('status-option-EXPIRED'));
    fireEvent.click(screen.getByTestId('filter-status-apply'));
    await waitFor(() => expect(lastParams()).toEqual({ status: 'DECLINED,EXPIRED' }));
    expect(location).toBe('/sign/envelopes?status=DECLINED%2CEXPIRED');
  });

  it('In progress offers Sent, In progress and Correcting only', async () => {
    stub();
    show('/sign/envelopes?view=in_progress');
    await screen.findByTestId('agreement-row-r:r1');
    fireEvent.click(screen.getByTestId('filter-status'));
    const options = within(screen.getByTestId('filter-status-panel')).getAllByRole('checkbox');
    expect(options.map((o) => o.dataset['testid'])).toEqual(['status-option-SENT', 'status-option-IN_PROGRESS', 'status-option-CORRECTING']);
  });

  it('Quick views and Date combine with the rest; each chip removes its own filter; Clear all keeps the view', async () => {
    stub();
    show('/sign/envelopes?view=completed&status=COMPLETED');
    await screen.findByTestId('agreement-row-r:r1');
    fireEvent.click(screen.getByTestId('filter-quick'));
    fireEvent.click(screen.getByTestId('quick-option-expiring_soon'));
    fireEvent.click(screen.getByTestId('filter-quick-apply'));
    await waitFor(() => expect(lastParams()).toEqual({ view: 'completed', status: 'COMPLETED', quick: 'expiring_soon' }));
    fireEvent.click(screen.getByTestId('filter-date'));
    fireEvent.click(screen.getByTestId('date-option-30d'));
    fireEvent.click(screen.getByTestId('date-basis-sent'));
    fireEvent.click(screen.getByTestId('filter-date-apply'));
    await waitFor(() => expect(lastParams()).toMatchObject({ date: '30d', basis: 'sent', quick: 'expiring_soon' }));
    fireEvent.click(screen.getByTestId('chip-remove-quick'));
    await waitFor(() => expect(lastParams()).toEqual({ view: 'completed', status: 'COMPLETED', date: '30d', basis: 'sent' }));
    fireEvent.click(screen.getByTestId('chips-clear-all'));
    await waitFor(() => expect(lastParams()).toEqual({ view: 'completed', date: 'all' }));
    expect(screen.queryByTestId('agreements-chips')).toBeNull();
  });

  it('search asks the server after a short pause (subject, documents, people, envelope id)', async () => {
    stub();
    show();
    await screen.findByTestId('agreement-row-r:r1');
    fireEvent.change(screen.getByTestId('agreements-search'), { target: { value: 'lease' } });
    await waitFor(() => expect(lastParams()).toEqual({ q: 'lease' }));
    expect(screen.getByTestId('chip-q')).toHaveTextContent('“lease”');
  });

  it('Folders filters by a folder and shows it as a chip', async () => {
    stub();
    show();
    await screen.findByTestId('agreement-row-r:r1');
    fireEvent.click(screen.getByTestId('filter-folder'));
    fireEvent.click(await screen.findByTestId('folder-option-f1'));
    await waitFor(() => expect(lastParams()).toEqual({ folder: 'f1' }));
    expect(await screen.findByTestId('chip-folder')).toHaveTextContent('Folder: Leases');
  });

  it('the Filters panel holds every control and applies them together', async () => {
    stub();
    show();
    await screen.findByTestId('agreement-row-r:r1');
    fireEvent.click(screen.getByTestId('filter-panel-open'));
    const panel = await screen.findByTestId('filter-panel');
    fireEvent.click(within(panel).getByTestId('status-option-VOIDED'));
    fireEvent.click(within(panel).getByTestId('quick-option-upcoming'));
    fireEvent.click(within(panel).getByTestId('date-option-12m'));
    fireEvent.click(screen.getByTestId('filter-panel-apply'));
    await waitFor(() => expect(lastParams()).toEqual({ status: 'VOIDED', quick: 'upcoming', date: '12m' }));
  });

  it('Sender shows only for a Business user who may read the whole organization, with the senders the server names', async () => {
    stub();
    const { unmount } = show();
    await screen.findByTestId('agreement-row-r:r1');
    expect(screen.queryByTestId('filter-sender')).toBeNull();
    unmount();
    readAll = true;
    agreements.mockResolvedValue(page([S(sent('s1', 'SENT'))], { senders: [{ id: 'u-2', name: 'Anu' }] }));
    show();
    await screen.findByTestId('agreement-row-s:s1');
    fireEvent.click(screen.getByTestId('filter-sender'));
    fireEvent.click(screen.getByTestId('sender-option-u-2'));
    fireEvent.click(screen.getByTestId('filter-sender-apply'));
    await waitFor(() => expect(lastParams()).toEqual({ sender: 'u-2' }));
    expect(await screen.findByTestId('chip-sender')).toHaveTextContent('Sender: Anu');
  });
});

describe('row actions (the server’s actions only)', () => {
  it('a received row: Sign or Signed copy first; "⋮" has Move and Delete from my inbox', async () => {
    stub();
    removeFromInbox.mockResolvedValue({ removed: true });
    show();
    expect(await screen.findByTestId('received-sign-r1')).toBeInTheDocument();
    // LIST-STATUS-1 — the label is the envelope status; the line says it needs the user.
    expect(screen.getByTestId('row-status-r:r1')).not.toHaveTextContent('Needs your signature');
    expect(screen.getByTestId('agreement-line-r:r1')).toHaveTextContent(/^Needs your signature/);
    expect(screen.getByTestId('received-copy-r2')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('row-menu-r:r2'));
    expect(screen.getByTestId('received-move-r2')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('received-delete-r2'));
    await waitFor(() => expect(removeFromInbox).toHaveBeenCalledWith('r2'));
    await waitFor(() => expect(agreements).toHaveBeenCalledTimes(2));
  });

  it('a sent row: Download first; Delete in "⋮" confirms first', async () => {
    stub();
    del.mockResolvedValue({ deleted: true });
    show();
    expect(await screen.findByTestId('download-s1')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('row-menu-s:s1'));
    fireEvent.click(screen.getByTestId('delete-s1'));
    fireEvent.click(await screen.findByTestId('confirm-envelope-action'));
    await waitFor(() => expect(del).toHaveBeenCalledWith('s1'));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Moved to Deleted'));
  });

  it('a draft: "⋮" Delete draft removes it outright', async () => {
    agreements.mockResolvedValue(page([S(sent('d1', 'DRAFT', { sent_at: null, actions: acts('edit', 'delete_draft') }))]));
    delDraft.mockResolvedValue({ deleted: true });
    show();
    fireEvent.click(await screen.findByTestId('row-menu-s:d1'));
    fireEvent.click(screen.getByTestId('delete-draft-d1'));
    fireEvent.click(await screen.findByTestId('confirm-envelope-action'));
    await waitFor(() => expect(delDraft).toHaveBeenCalledWith('d1'));
  });

  // WEB-DELETED-1 A2 (UAT DEL-05) — another application's envelope: Delete disabled with the reason.
  it('an expired envelope sent from Aramo ATS shows a disabled Delete with the reason', async () => {
    agreements.mockResolvedValue(page([S(sent('a1', 'EXPIRED', { source_application: 'aramo-ats', actions: acts() }))]));
    show();
    fireEvent.click(await screen.findByTestId('row-menu-s:a1'));
    const btn = screen.getByTestId('delete-disabled-a1');
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute('title', 'Sent from Aramo ATS. Delete it in Aramo ATS.');
    expect(screen.queryByTestId('delete-a1')).toBeNull();
  });

  // FORMS-1 R-4 — an envelope a form's respondent started is tagged with the form's name.
  it('a sent envelope from a form shows "via form: <name>"; others show no tag', async () => {
    agreements.mockResolvedValue(page([S(sent('v1', 'SENT', { via_form: { form_id: 'f1', name: 'Volunteer waiver' } })), S(sent('v2', 'SENT'))]));
    show();
    expect(await screen.findByTestId('via-form-s:v1')).toHaveTextContent('via form: Volunteer waiver');
    expect(screen.queryByTestId('via-form-s:v2')).toBeNull();
  });

  it('C3 — a row without server actions (older server) offers no action at all', async () => {
    agreements.mockResolvedValue(page([S(sent('o1', 'COMPLETED'))]));
    show();
    await screen.findByTestId('agreement-row-s:o1');
    expect(screen.queryByTestId('download-o1')).toBeNull();
    // Move to folder needs no server action (the folder is the user's own).
    fireEvent.click(screen.getByTestId('row-menu-s:o1'));
    expect(screen.queryByTestId('delete-o1')).toBeNull();
    expect(screen.getByTestId('move-to-folder-o1')).toBeInTheDocument();
  });

  it('a live correction pause reads "Correcting"; a scheduled purge is tagged', async () => {
    agreements.mockResolvedValue(
      page([S(sent('c1', 'SENT', { correcting: true })), S(sent('p1', 'COMPLETED', { purge: { state: 'SCHEDULED', due_at: '2027-01-01T00:00:00.000Z', executed_at: null } }))]),
    );
    show();
    expect(await screen.findByTestId('row-status-s:c1')).toHaveTextContent('Correcting');
    expect(within(screen.getByTestId('agreement-row-s:p1')).getByText(/purge|Purge/)).toBeInTheDocument();
  });
});

// LIST-STATUS-1 (LOCKED b05aee7e) — every row: label = envelope status, line never repeats it.
describe('row status display (LIST-STATUS-1)', () => {
  it('label and line come from the shared display and never repeat each other', async () => {
    agreements.mockResolvedValue(page([S(sent('e1', 'EXPIRED')), S(sent('v1', 'VOIDED')), S(sent('d1', 'DRAFT')), S(sent('p1', 'IN_PROGRESS'))]));
    show();
    expect(await screen.findByTestId('row-status-s:e1')).toHaveTextContent('Expired');
    expect(screen.getByTestId('agreement-line-s:e1')).toHaveTextContent(/^$/);
    expect(screen.getByTestId('row-status-s:v1')).toHaveTextContent('Voided');
    expect(screen.getByTestId('agreement-line-s:d1')).toHaveTextContent('Not sent');
    expect(screen.getByTestId('row-status-s:p1')).toHaveTextContent('In progress');
    expect(screen.getByTestId('agreement-line-s:p1')).toHaveTextContent(/^Waiting for others · /);
  });
});

describe('Waiting for you — Sign from the list (W2, LIST-SELF-SIGN-1)', () => {
  const assign = vi.fn();
  const waiting = (over: Partial<EnvelopeRow> & Record<string, unknown> = {}) => sent('w1', 'SENT', { awaiting_you: true, actions: acts('sign'), ...over });

  it('says "Waiting for you" under its status; Sign opens the server’s my_inbox_item_id through inbox signing', async () => {
    vi.stubGlobal('location', { ...window.location, assign });
    agreements.mockResolvedValue(page([S(waiting({ my_inbox_item_id: 'b-1' }))]));
    inboxSign.mockResolvedValue({ signing_url: 'https://sign.example/s/t' });
    show();
    expect(await screen.findByTestId('row-status-s:w1')).toHaveTextContent('Sent');
    expect(screen.getByTestId('agreement-line-s:w1')).toHaveTextContent('Waiting for you');
    fireEvent.click(screen.getByTestId('sign-w1'));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://sign.example/s/t'));
    vi.unstubAllGlobals();
  });

  it('without my_inbox_item_id, Sign opens a self-sign session', async () => {
    vi.stubGlobal('location', { ...window.location, assign });
    agreements.mockResolvedValue(page([S(waiting())]));
    selfSignSession.mockResolvedValue({ token: 'tok' });
    show();
    fireEvent.click(await screen.findByTestId('sign-w1'));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/s/tok'));
    vi.unstubAllGlobals();
  });

  it('A2 SGN-2/SGN-3 — a refused Sign says why and reloads the list', async () => {
    agreements.mockResolvedValue(page([S(waiting())]));
    selfSignSession.mockRejectedValue(new Error('Not your turn'));
    show();
    fireEvent.click(await screen.findByTestId('sign-w1'));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    await waitFor(() => expect(agreements).toHaveBeenCalledTimes(2));
  });

  it('C3 — awaiting_you without the server’s actions.sign shows the label but no Sign', async () => {
    agreements.mockResolvedValue(page([S(waiting({ actions: acts() }))]));
    show();
    expect(await screen.findByTestId('agreement-line-s:w1')).toHaveTextContent('Waiting for you');
    expect(screen.queryByTestId('sign-w1')).toBeNull();
  });
});

describe('Deleted (a view under Agreements; WEB-DELETED-1 groups kept)', () => {
  it('Sent by me, then Received, each with Restore where the server allows it', async () => {
    agreements.mockResolvedValue(
      page([
        R(recv('r9', 'COMPLETED', { actions: { sign: false, download: true, delete: false, restore: true, report: false } })),
        S(sent('x1', 'COMPLETED', { actions: acts('restore') })),
        S(sent('x2', 'COMPLETED', { actions: acts() })),
      ]),
    );
    restoreEnvelope.mockResolvedValue({ restored: true });
    returnToInbox.mockResolvedValue({ restored: true });
    show('/sign/envelopes?view=deleted');
    expect(await screen.findByTestId('deleted-sent-heading')).toHaveTextContent('Sent by me');
    expect(screen.getByTestId('deleted-received')).toHaveTextContent('Received');
    const order = screen.getAllByTestId(/^(agreement-row-|deleted-sent-heading$|deleted-received$)/).map((r) => r.dataset['testid']);
    expect(order).toEqual(['deleted-sent-heading', 'agreement-row-s:x1', 'agreement-row-s:x2', 'deleted-received', 'agreement-row-r:r9']);
    expect(lastParams()).toEqual({ view: 'deleted' });
    expect(screen.queryByTestId('restore-x2')).toBeNull();
    // A deleted row is not moved or deleted again from here.
    expect(screen.queryByTestId('row-menu-s:x1')).toBeNull();
    fireEvent.click(screen.getByTestId('restore-x1'));
    await waitFor(() => expect(restoreEnvelope).toHaveBeenCalledWith('x1'));
    fireEvent.click(screen.getByTestId('deleted-received-restore-r9'));
    await waitFor(() => expect(returnToInbox).toHaveBeenCalledWith('r9'));
  });
});

describe('bulk select, columns and paging', () => {
  it('select rows; Move takes them together; Delete only those the server allows (and says how many stay)', async () => {
    stub();
    del.mockResolvedValue({ deleted: true });
    removeFromInbox.mockResolvedValue({ removed: true });
    show();
    await screen.findByTestId('agreement-row-r:r1');
    fireEvent.click(screen.getByTestId('select-s:s1'));
    fireEvent.click(screen.getByTestId('select-s:s2'));
    expect(screen.getByTestId('bulk-bar')).toHaveTextContent('2 selected');
    fireEvent.click(screen.getByTestId('bulk-move'));
    expect(await screen.findByText('2 agreements')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByTestId('bulk-delete'));
    expect(await screen.findByTestId('bulk-delete-skipped')).toHaveTextContent('1 of the selected can’t be deleted');
    fireEvent.click(screen.getByTestId('confirm-envelope-action'));
    await waitFor(() => expect(del).toHaveBeenCalledTimes(1));
    expect(del).toHaveBeenCalledWith('s1');
  });

  // PO 2026-12-12 — the header actions show all the time above the list, greyed out until a row is selected.
  it('the actions bar is always above the list; its buttons are off until a row is selected', async () => {
    stub();
    show();
    await screen.findByTestId('agreement-row-r:r1');
    expect(screen.getByTestId('bulk-bar')).toHaveTextContent('Select agreements to move, delete or download them.');
    for (const id of ['bulk-move', 'bulk-delete', 'bulk-download']) expect(screen.getByTestId(id)).toBeDisabled();
    expect(screen.queryByText('Clear selection')).toBeNull();
    fireEvent.click(screen.getByTestId('select-s:s1'));
    expect(screen.getByTestId('bulk-move')).toBeEnabled();
    expect(screen.getByText('Clear selection')).toBeInTheDocument();
  });

  // UAT 2026-12-12 — the ⋮ menu is drawn over the page, never clipped by the table's scroll frame.
  it('the row menu opens outside the table and closes on Escape', async () => {
    stub();
    show();
    await screen.findByTestId('agreement-row-r:r1');
    fireEvent.click(screen.getByTestId('row-menu-s:s1'));
    const menu = await screen.findByRole('menu');
    expect(menu.closest('table')).toBeNull();
    expect(menu.parentElement).toBe(document.body);
    expect(menu).toHaveStyle({ position: 'fixed' });
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  });

  it('select all on the page', async () => {
    stub();
    show();
    await screen.findByTestId('agreement-row-r:r1');
    fireEvent.click(screen.getByTestId('select-all'));
    expect(screen.getByTestId('bulk-bar')).toHaveTextContent('4 selected');
  });

  it('the column picker hides a column (remembered for this browser)', async () => {
    stub();
    show();
    await screen.findByTestId('agreement-row-r:r1');
    expect(screen.getByRole('columnheader', { name: 'Folder' })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('column-picker'));
    fireEvent.click(screen.getByTestId('column-option-folder'));
    expect(screen.queryByRole('columnheader', { name: 'Folder' })).toBeNull();
    window.localStorage.removeItem('aramo.sign.agreements.columns');
  });

  it('Next and Previous page with the server’s cursor; 25 / 50 / 100 per page', async () => {
    agreements.mockResolvedValue(page([S(sent('s1', 'SENT'))], { next_cursor: 'op', total: 60 }));
    show();
    await screen.findByTestId('agreement-row-s:s1');
    expect(screen.getByTestId('page-prev')).toBeDisabled();
    fireEvent.click(screen.getByTestId('page-next'));
    await waitFor(() => expect(lastParams()).toEqual({ cursor: 'op' }));
    expect(screen.getByTestId('agreements-count')).toHaveTextContent('26–26 of 60');
    fireEvent.click(screen.getByTestId('page-prev'));
    await waitFor(() => expect(lastParams()).toEqual({}));
    fireEvent.change(screen.getByTestId('page-size'), { target: { value: '50' } });
    await waitFor(() => expect(lastParams()).toEqual({ size: '50' }));
  });
});

describe('a folder page is the same list in that folder', () => {
  it('the folder name, the folder in every server call, no Folders filter', async () => {
    stub();
    show('/sign/folders/f1', { folder: { id: 'f1', name: 'Leases' } });
    await screen.findByTestId('agreement-row-r:r1');
    expect(screen.getByTestId('agreements-title')).toHaveTextContent('Leases');
    expect(lastParams()).toEqual({ folder: 'f1' });
    expect(screen.queryByTestId('filter-folder')).toBeNull();
    fireEvent.click(screen.getByTestId('filter-quick'));
    fireEvent.click(screen.getByTestId('quick-option-action_required'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('filter-quick-apply'));
    });
    await waitFor(() => expect(lastParams()).toEqual({ folder: 'f1', quick: 'action_required' }));
    expect(location).toBe('/sign/folders/f1?quick=action_required');
  });
});

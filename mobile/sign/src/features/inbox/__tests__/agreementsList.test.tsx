// LIST-MODEL-1 (Directive v1.0 LOCKED 2026-12-10) LM-4 — the app's Agreements list reads the
// server's pages with the same parameters as Sign web; the filter sheet and the chips under the
// search are the shared model's layers.
import { DEFAULT_QUERY, type AgreementsQuery } from '@aramo/sign-client';
import { fireEvent, render, screen } from '@testing-library/react-native';

import { ApiError } from '../../../api/errors';
import type { WorkspaceClient } from '../../../api/workspaceClient';
import { ActiveFilterChips } from '../ActiveFilterChips';
import { FilterSheet } from '../FilterSheet';
import { fetchAgreementsPage, queryFromRoute, rowsOfPages, type AgreementsServerPage } from '../agreementsList';
import { received, sent } from './fixtures';

jest.setTimeout(30_000);

describe('the route’s list state', () => {
  it('reads web’s URL parameters', () => {
    expect(queryFromRoute({ query: 'quick=action_required' }).quick).toBe('action_required');
    expect(queryFromRoute({ query: 'view=deleted' }).view).toBe('deleted');
    expect(queryFromRoute(undefined)).toEqual(DEFAULT_QUERY);
  });

  it('maps the older filter / range names by the shared rule', () => {
    expect(queryFromRoute({ filter: 'needs_me' }).quick).toBe('action_required');
    expect(queryFromRoute({ filter: 'drafts' }).view).toBe('drafts');
    expect(queryFromRoute({ filter: 'done', range: '30d' })).toMatchObject({ view: 'completed', date: '30d' });
    expect(queryFromRoute({ filter: 'all' })).toEqual(DEFAULT_QUERY);
  });
});

describe('the server page', () => {
  const PAGE: AgreementsServerPage = {
    items: [
      { kind: 'received', key: 'r:r1', subject: 'Offer', status: 'SENT', activity_at: '2026-12-09T00:00:00.000Z', item: { ...received({ subject: 'Offer' }), id: 'r1' } },
      { kind: 'sent', key: 's:e1', subject: 'NDA', status: 'COMPLETED', activity_at: '2026-12-08T00:00:00.000Z', item: { ...sent('COMPLETED', { subject: 'NDA' }), id: 'e1' } },
    ],
    next_cursor: 'op',
    total: 30,
    counts: { all: 30, drafts: 0, in_progress: 10, completed: 20 },
    senders: [],
  };

  it('asks with the shared parameters (defaults left out) and the cursor', async () => {
    const call = jest.fn(async () => PAGE);
    const ws = { call } as unknown as WorkspaceClient;
    const q: AgreementsQuery = { ...DEFAULT_QUERY, view: 'in_progress', statuses: ['DECLINED', 'EXPIRED'], quick: 'expiring_soon' };
    await fetchAgreementsPage(ws, q, 'op');
    expect(call).toHaveBeenCalledWith('/v1/sign/sender/agreements', 'get', {
      query: { view: 'in_progress', status: 'DECLINED,EXPIRED', quick: 'expiring_soon', cursor: 'op' },
    });
  });

  it('a 403 (may not read sent envelopes) is null, so the inbox alone is listed', async () => {
    const ws = { call: jest.fn(async () => Promise.reject(new ApiError({ status: 403, code: 'FORBIDDEN', reason: 'forbidden' as never }))) } as unknown as WorkspaceClient;
    await expect(fetchAgreementsPage(ws, DEFAULT_QUERY, null)).resolves.toBeNull();
  });

  it('pages become list rows in the server’s order', () => {
    const rows = rowsOfPages([PAGE, null]);
    expect(rows.map((r) => [r.kind, r.key])).toEqual([
      ['received', 'r:r1'],
      ['sent', 's:e1'],
    ]);
  });
});

describe('the filter sheet (§3.8)', () => {
  const onClose = jest.fn();
  const open = (query: AgreementsQuery = DEFAULT_QUERY, showSender = false) => {
    const onApply = jest.fn();
    onClose.mockClear();
    render(<FilterSheet visible query={query} senders={[{ id: 'u-2', name: 'Anu' }]} showSender={showSender} onApply={onApply} onClose={onClose} />);
    return onApply;
  };

  it('Views (incl. Deleted), Status (several), Quick view, Date and its basis apply together', () => {
    const onApply = open();
    fireEvent.press(screen.getByTestId('filter-view-in_progress'));
    fireEvent.press(screen.getByTestId('filter-status-SENT'));
    fireEvent.press(screen.getByTestId('filter-status-CORRECTING'));
    fireEvent.press(screen.getByTestId('filter-quick-expiring_soon'));
    fireEvent.press(screen.getByTestId('filter-date-30d'));
    fireEvent.press(screen.getByTestId('filter-basis-sent'));
    expect(onApply).not.toHaveBeenCalled();
    fireEvent.press(screen.getByTestId('filter-apply'));
    expect(onApply).toHaveBeenCalledWith({ ...DEFAULT_QUERY, view: 'in_progress', statuses: ['SENT', 'CORRECTING'], quick: 'expiring_soon', date: '30d', dateBasis: 'sent' });
    expect(screen.getByTestId('filter-view-deleted')).toBeTruthy();
  });

  it('the Status list offers only what the view can hold; a view change drops the rest', () => {
    const onApply = open({ ...DEFAULT_QUERY, statuses: ['DECLINED', 'COMPLETED'] });
    fireEvent.press(screen.getByTestId('filter-view-completed'));
    expect(screen.queryByTestId('filter-status-DECLINED')).toBeNull();
    fireEvent.press(screen.getByTestId('filter-apply'));
    expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ view: 'completed', statuses: ['COMPLETED'] }));
  });

  // LIST-STATUS-1 L-4 (UAT AP-511) — as web: Clear all clears, applies and closes at once.
  it('Sender shows only when allowed; Clear all keeps the view, applies and closes', () => {
    const plain = open();
    expect(screen.queryByTestId('filter-sender-any')).toBeNull();
    screen.unmount();
    const onApply = open({ ...DEFAULT_QUERY, view: 'drafts', q: 'nda', quick: 'upcoming' }, true);
    fireEvent.press(screen.getByTestId('filter-sender-u-2'));
    fireEvent.press(screen.getByTestId('filter-clear'));
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply).toHaveBeenCalledWith({ ...DEFAULT_QUERY, view: 'drafts', date: 'all', cursor: null });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(plain).not.toHaveBeenCalled();
  });

  it('Cancel closes without applying the unapplied choices (as web)', () => {
    const onApply = open({ ...DEFAULT_QUERY, statuses: ['DRAFT'] });
    fireEvent.press(screen.getByTestId('filter-status-SENT'));
    fireEvent.press(screen.getByTestId('filter-cancel'));
    expect(onApply).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('the chips under the search', () => {
  it('each active filter is a chip that removes itself; Clear all keeps the view', () => {
    const onChange = jest.fn();
    const q: AgreementsQuery = { ...DEFAULT_QUERY, view: 'completed', statuses: ['COMPLETED'], quick: 'upcoming', sender: 'u-2' };
    render(<ActiveFilterChips query={q} senderName="Anu" onChange={onChange} />);
    expect(screen.getByTestId('chip-sender')).toBeTruthy();
    expect(screen.getByText('Sender: Anu')).toBeTruthy();
    expect(screen.getByText('Date: Last 6 months')).toBeTruthy();
    fireEvent.press(screen.getByTestId('chip-quick'));
    expect(onChange).toHaveBeenLastCalledWith({ ...q, quick: null, cursor: null });
    fireEvent.press(screen.getByTestId('chips-clear-all'));
    expect(onChange).toHaveBeenLastCalledWith({ ...DEFAULT_QUERY, view: 'completed', date: 'all' });
  });

  it('nothing active, no chips', () => {
    render(<ActiveFilterChips query={{ ...DEFAULT_QUERY, date: 'all' }} onChange={jest.fn()} />);
    expect(screen.queryByTestId('filter-chips')).toBeNull();
  });
});

// Home view (M-A4 §2; handoff §2A): banner, welcome, chips, Needs your signature with Sign
// (LIST-MODEL-1 LM-5), "You’re all caught up", 5 activity rows, swipe hint, View all agreements.
import { fireEvent, render, screen, within } from '@testing-library/react-native';
import { RefreshControl } from 'react-native';

import { mergeAgreements } from '../../inbox/agreementsModel';
import { received, sent } from '../../inbox/__tests__/fixtures';
import type { BillingAccount, InboxList } from '../../inbox/types';
import { HomeView, type HomeViewProps } from '../HomeBody';
import { homeModel } from '../homeModel';

const NOW = Date.parse('2026-10-20T13:00:00.000Z');

function props(over: Partial<HomeViewProps> = {}): HomeViewProps {
  const task = received({
    subject: 'Offer letter',
    can_sign: true,
    sent_at: '2026-10-20T10:00:00.000Z',
  });
  const rows = mergeAgreements(
    [sent('IN_PROGRESS', { subject: 'MSA' }), sent('DRAFT', { subject: 'Draft NDA' })],
    { waiting: [task], completed: [], other: [] } as unknown as InboxList,
  );
  const billing = {
    tenant_kind: 'PERSONAL',
    subscription: { source: 'FREE' },
    allowance: { limit: 5, used: 1, remaining: 4, daily: { limit: 2, used: 0, remaining: 2 } },
  } as unknown as BillingAccount;
  return {
    model: homeModel({ rows, displayName: 'Priya Raman', billing, now: NOW }),
    online: true,
    showHint: true,
    onDismissHint: jest.fn(),
    onChip: jest.fn(),
    onSign: jest.fn(),
    onRow: jest.fn(),
    onViewAll: jest.fn(),
    now: NOW,
    ...over,
  };
}

describe('HomeView', () => {
  it('renders the plan banner, welcome, chips, tasks and activity', () => {
    render(<HomeView {...props()} />);
    expect(screen.getByText('4 of 5 free sends left this month')).toBeTruthy();
    expect(screen.getByText('Up to 2 a day. Signing is always free.')).toBeTruthy();
    expect(screen.getByText('Welcome, Priya')).toBeTruthy();
    expect(screen.getByText('Needs your signature (1)')).toBeTruthy();
    expect(screen.getByText('From Northwind Staffing · 3h')).toBeTruthy();
    expect(screen.getByText('Agreement activity')).toBeTruthy();
    expect(screen.getByText('MSA')).toBeTruthy();
    expect(screen.getByText('Draft NDA')).toBeTruthy();
    expect(screen.queryByText(/tomorrow/i)).toBeNull();
  });

  it('chips, Sign, rows and View all call through', () => {
    const p = props();
    render(<HomeView {...p} />);
    fireEvent.press(screen.getByTestId('home-chip-waiting'));
    fireEvent.press(screen.getByTestId('home-chip-drafts'));
    // LIST-MODEL-1 LM-5 — each chip opens Agreements already set (the shared card rule).
    expect(p.onChip).toHaveBeenNthCalledWith(1, expect.objectContaining({ filter: 'waiting', query: 'quick=waiting_for_others&date=all' }));
    expect(p.onChip).toHaveBeenNthCalledWith(2, expect.objectContaining({ filter: 'drafts', query: 'view=drafts&date=all' }));
    const task = p.model.tasks[0];
    fireEvent.press(screen.getByTestId(`home-sign-${task?.inboxItemId}`));
    expect(p.onSign).toHaveBeenCalledWith(task);
    fireEvent.press(screen.getByText('MSA'));
    expect(p.onRow).toHaveBeenCalledWith(expect.objectContaining({ subject: 'MSA' }));
    fireEvent.press(screen.getByTestId('home-view-all'));
    expect(p.onViewAll).toHaveBeenCalled();
  });

  it('Sign is disabled offline with the reason, and the offline banner shows', () => {
    const p = props({ online: false });
    render(<HomeView {...p} />);
    expect(screen.getByText('Offline · showing saved data')).toBeTruthy();
    fireEvent.press(screen.getByTestId(`home-sign-${p.model.tasks[0]?.inboxItemId}`));
    expect(p.onSign).not.toHaveBeenCalled();
  });

  it('shows "You’re all caught up" with nothing to sign, and no banner for Business', () => {
    const rows = mergeAgreements([sent('COMPLETED')], null);
    render(
      <HomeView {...props({ model: homeModel({ rows, displayName: null, billing: null }) })} />,
    );
    expect(screen.getByText('You’re all caught up')).toBeTruthy();
    expect(screen.getByText('Needs your signature (0)')).toBeTruthy();
    expect(screen.getByText('Welcome')).toBeTruthy();
    expect(screen.queryByTestId('home-plan-banner')).toBeNull();
  });

  it('swipe hint: Got it dismisses; hidden once dismissed', () => {
    const p = props();
    const { rerender } = render(<HomeView {...p} />);
    fireEvent.press(screen.getByTestId('home-hint-ok'));
    expect(p.onDismissHint).toHaveBeenCalled();
    rerender(<HomeView {...p} showHint={false} />);
    expect(screen.queryByTestId('home-hint-ok')).toBeNull();
  });

  it('M-A12 W1-D: "See plans ›" opens Plans; LM-5: "Needs your signature" See all calls through', () => {
    const onPlans = jest.fn();
    const onTasks = jest.fn();
    render(<HomeView {...props({ onPlans, onTasks })} />);
    expect(screen.getByText('See plans ›')).toBeTruthy();
    fireEvent.press(screen.getByTestId('home-plan-action'));
    expect(onPlans).toHaveBeenCalled();
    fireEvent.press(screen.getByTestId('home-tasks'));
    expect(onTasks).toHaveBeenCalled();
  });

  it('M-A12 W1-D.3: no sends left — signing is always free', () => {
    const billing = {
      tenant_kind: 'PERSONAL',
      subscription: { source: 'FREE' },
      allowance: { limit: 5, used: 5, remaining: 0 },
    } as unknown as BillingAccount;
    const model = homeModel({ rows: [], displayName: null, billing, now: NOW });
    render(<HomeView {...props({ model, onPlans: jest.fn() })} />);
    expect(screen.getByText('No sends left this month. Signing is always free.')).toBeTruthy();
  });
});

describe('LM-5 — Home counts are the server count of the list each opens (§3.9)', () => {
  it('uses the server counts when loaded; drafts saved only on this phone add to Drafts', () => {
    const rows = mergeAgreements([sent('IN_PROGRESS')], null, [
      { localId: 'l1', envelopeId: null, baseRevision: null, step: 'documents', updatedAt: '2026-10-05T00:00:00.000Z', payload: {} } as never,
    ]);
    const counts = { needs_signature: 3, awaiting: 52, drafts: 4, completed_month: 1, declined_expired: 2, expiring_soon: 0 };
    const m = homeModel({ rows, displayName: null, billing: null, counts });
    expect(m.chips.map((c) => [c.label, c.count])).toEqual([
      ['Waiting for others', 52],
      ['Drafts', 5],
    ]);
    expect(m.tasksHeading).toBe('Needs your signature (3)');
  });
});

describe('M-A20 — Welcome and the count chips stay fixed; the rest scrolls', () => {
  it('Welcome and chips are outside the scroll view; banner, tasks and activity inside, banner first', () => {
    const refresh = <RefreshControl refreshing={false} onRefresh={jest.fn()} />;
    const p = props({ refreshControl: refresh });
    render(<HomeView {...p} />);
    const fixed = screen.getByTestId('home-fixed');
    const scroll = screen.getByTestId('home-scroll');
    expect(within(fixed).getByTestId('home-welcome')).toBeTruthy();
    expect(within(fixed).getByTestId('home-chip-waiting')).toBeTruthy();
    expect(within(scroll).queryByTestId('home-welcome')).toBeNull();
    expect(within(scroll).queryByTestId('home-chip-waiting')).toBeNull();
    expect(within(fixed).queryByTestId('home-plan-banner')).toBeNull();
    expect(within(scroll).getByTestId('home-plan-banner')).toBeTruthy();
    expect(within(scroll).getByText('Needs your signature (1)')).toBeTruthy();
    expect(within(scroll).getByText('Agreement activity')).toBeTruthy();
    // The plan banner comes first in the scrolling area (moved from above Welcome).
    const tree = JSON.stringify(screen.toJSON());
    expect(tree.indexOf('home-plan-banner')).toBeLessThan(tree.indexOf('Needs your signature'));
    // Pull to refresh stays on the scroll view.
    expect(scroll.props.refreshControl).toBe(refresh);
    // A chip still opens Agreements with its filter.
    fireEvent.press(within(fixed).getByTestId('home-chip-waiting'));
    expect(p.onChip).toHaveBeenCalledWith(expect.objectContaining({ filter: 'waiting' }));
  });

  it('with no chips the fixed area is just Welcome', () => {
    const base = props();
    render(<HomeView {...base} model={{ ...base.model, chips: [] }} />);
    const fixed = screen.getByTestId('home-fixed');
    expect(within(fixed).getByTestId('home-welcome')).toBeTruthy();
    expect(within(fixed).queryAllByTestId(/home-chip-/)).toHaveLength(0);
  });
});

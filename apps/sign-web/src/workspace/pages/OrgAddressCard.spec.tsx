import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiError } from '@aramo/fe-foundation';
import { describe, expect, it, vi } from 'vitest';

import type { SubdomainApi } from '../subdomain-api';

import { OrgAddressCard } from './OrgAddressCard';

// SUBDOMAIN-1 (LOCKED) S-6 — "Choose your Aramo address" (owner, no address yet).
// The shared rule checks the format at once; the server answers availability and
// sets the address once; the page then reloads (onDone) so the Organization links appear.

function fakeApi(over: Partial<SubdomainApi> = {}): SubdomainApi {
  return {
    status: vi.fn(async () => ({ subdomain: null, host: null, suggestion: 'manjal', can_set: true, owner: true })),
    check: vi.fn(async (s: string) => ({ subdomain: s, available: true, reason: null })),
    set: vi.fn(async (s: string) => ({ subdomain: s, host: `${s}.aramo.ai`, suggestion: null, can_set: false })),
    ...over,
  };
}

describe('OrgAddressCard', () => {
  it('prefills the suggestion, checks it, saves it and reloads', async () => {
    const api = fakeApi();
    const onDone = vi.fn();
    render(<OrgAddressCard api={api} onDone={onDone} />);
    expect(await screen.findByDisplayValue('manjal')).toBeInTheDocument();
    expect(await screen.findByText('This address is available.')).toBeInTheDocument();
    expect(api.check).toHaveBeenCalledWith('manjal');
    fireEvent.click(screen.getByTestId('org-address-save'));
    expect(await screen.findByTestId('org-address-done')).toHaveTextContent('manjal.aramo.ai');
    expect(api.set).toHaveBeenCalledWith('manjal');
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('shows the shared rule’s words at once, without asking the server', async () => {
    const api = fakeApi();
    render(<OrgAddressCard api={api} onDone={vi.fn()} />);
    const input = await screen.findByTestId('org-address-input');
    fireEvent.change(input, { target: { value: 'ab' } });
    expect(await screen.findByText('Use at least 3 characters.')).toBeInTheDocument();
    fireEvent.change(input, { target: { value: 'sign' } });
    expect(await screen.findByText('This address is reserved by Aramo. Choose another.')).toBeInTheDocument();
    expect(screen.getByTestId('org-address-save')).toBeDisabled();
  });

  it('a taken address (live check) blocks saving', async () => {
    const api = fakeApi({ check: vi.fn(async (s: string) => ({ subdomain: s, available: false, reason: 'subdomain_taken' as const })) });
    render(<OrgAddressCard api={api} onDone={vi.fn()} />);
    expect(await screen.findByText('This address is already taken. Choose another.')).toBeInTheDocument();
    expect(screen.getByTestId('org-address-save')).toBeDisabled();
  });

  it('the server’s refusal at save is shown with the shared words; nothing reloads', async () => {
    const onDone = vi.fn();
    const api = fakeApi({
      set: vi.fn(async () => {
        throw new ApiError(409, 'held', 'TENANT_SUBDOMAIN_UNAVAILABLE', { reason: 'subdomain_held_by_domain' });
      }),
    });
    render(<OrgAddressCard api={api} onDone={onDone} />);
    await screen.findByText('This address is available.');
    fireEvent.click(screen.getByTestId('org-address-save'));
    expect(await screen.findByRole('alert')).toHaveTextContent('This address belongs to another organization’s domain. Choose another.');
    await waitFor(() => expect(onDone).not.toHaveBeenCalled());
  });
});

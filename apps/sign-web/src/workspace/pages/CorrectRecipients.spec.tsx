import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ApiError } from '@aramo/fe-foundation';
import type { PlacementAssignee, PlacedField } from '@aramo/field-placement-web';
import { CORRECTION_IDLE_WARNING_COPY, CORRECTION_REFUSAL_COPY, ENVELOPE_CHANGED, NO_SENDER_ACTIONS } from '@aramo/sign-client';
import { act } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EnvelopeDetail as Detail, EnvelopeField, Recipient } from '../api';

// SIGN-CORRECT-1 (LOCKED 6cb97ccd) §3 "Clients" / §5 + A1 (LOCKED 6bd04541) — the envelope page's
// "Correct recipients": shown only on actions.correct; the recipient editor in correction mode
// (acted recipients read-only, remove, add after everyone), fields for an added signer (at least
// one signature), the summary before "Correct", the shared refusal copy and a 412.

const detail = vi.fn();
const correct = vi.fn();
// SIGN-CORRECT-1 A2 — the pause calls (start returns the detail, as the server does).
// The pause starts from the envelope as shown (the last detail the page read).
let lastDetail: unknown = null;
const startCorrection = vi.fn(async (..._a: unknown[]) => lastDetail);
const cancelCorrection = vi.fn(async () => undefined);
const heartbeat = vi.fn(async (..._a: unknown[]) => ({ until: '2026-12-10T15:15:00Z' }));
const endCorrection = vi.fn();
vi.mock('../api', async (orig) => {
  const mod = await orig<typeof import('../api')>();
  return {
    ...mod,
    senderApi: {
      ...mod.senderApi,
      detail: async (...a: unknown[]) => (lastDetail = await detail(...a)),
      events: async () => ({ items: [] }),
      evidence: async () => null,
      correct: (...a: unknown[]) => correct(...a),
      startCorrection: (...a: unknown[]) => startCorrection(...a),
      heartbeatCorrection: (...a: unknown[]) => heartbeat(...a),
      cancelCorrection: (...a: unknown[]) => cancelCorrection(...(a as [])),
      endCorrection: (...a: unknown[]) => endCorrection(...a),
    },
  };
});
const toast = vi.fn();
vi.mock('../workspace', () => ({
  useWorkspace: () => ({ base: '/workspace', ctx: { can_send: true, user: { id: 'u-1' }, permissions: { manage_all: false } }, refreshCounts: vi.fn(), toast }),
}));
// The field editor renders PDFs (no canvas here): a stand-in places one field for the first new
// signer, of the type the test asks for, through the same onChange the real editor calls.
vi.mock('./CorrectionFieldEditor', async () => {
  const { toPlaced } = await import('./PrepareEditor');
  return {
    CorrectionFieldEditor: ({ assignees, value, onChange }: { assignees: readonly PlacementAssignee[]; value: readonly PlacedField[]; onChange: (f: readonly PlacedField[]) => void }) => {
      const place = (field_type: string) => {
        const f = toPlaced({ envelope_document_id: 'doc-1', signer_id: assignees[0]!.id, field_type, page_number: 0, x: 72, y: 100, width: 180, height: 40, required: true } as EnvelopeField);
        onChange([...value, { ...f, id: `k-${value.length + 1}` }]);
      };
      return (
        <div data-testid="field-editor-stub">
          <span data-testid="stub-assignees">{assignees.map((a) => a.label).join(',')}</span>
          <button type="button" onClick={() => place('SIGNATURE')}>
            place signature
          </button>
          <button type="button" onClick={() => place('TEXT')}>
            place text
          </button>
        </div>
      );
    },
  };
});
vi.mock('@aramo/document-templates-web/pdf', async (importOriginal) => ({ ...(await importOriginal<object>()), loadPdf: vi.fn() }));

import { EnvelopeDetail } from './EnvelopeDetail';

function rcp(n: number, over: Partial<Recipient> = {}): Recipient {
  return { id: `s${n}`, name: `Signer ${n}`, email: `s${n}@example.com`, status: 'PENDING', signing_order: n, recipient_kind: 'SIGNER', viewed_at: null, signed_at: null, declined_at: null, decline_reason: null, can_remind: false, can_correct: true, ...over };
}
function env(over: Partial<Detail> = {}): Detail {
  return {
    id: 'env-00000001', subject: 'Agreement', status: 'IN_PROGRESS', created_at: '2026-10-20T00:00:00Z', sent_at: '2026-10-20T00:00:00Z', completed_at: null, declined_at: null, voided_at: null,
    expires_at: null, signing_window_days: 30, sender: { id: 'u-1', name: 'Sender' }, editable: false, documents: [{ id: 'doc-1', title: 'Offer', ordinal: 1, content_type: 'application/pdf', byte_size: 1, source_sha256: 'a', field_count: 2 }],
    fields: [], revision: 7, corrections: [],
    recipients: [rcp(1, { status: 'SIGNED', signed_at: '2026-10-21T00:00:00Z', can_correct: false }), rcp(2)],
    actions: { ...NO_SENDER_ACTIONS, void: true, correct: true },
    ...over,
  };
}
function show() {
  render(
    <MemoryRouter initialEntries={['/workspace/envelopes/env-00000001']}>
      <Routes>
        <Route path="/workspace/envelopes/:id" element={<EnvelopeDetail />} />
      </Routes>
    </MemoryRouter>,
  );
}
async function open() {
  show();
  fireEvent.click(await screen.findByTestId('correct-recipients-open'));
  return screen.findByTestId('correct-recipients');
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('EnvelopeDetail — Correct recipients (SIGN-CORRECT-1)', () => {
  it('is offered only when the server allows actions.correct', async () => {
    detail.mockResolvedValue(env({ actions: { ...NO_SENDER_ACTIONS, void: true, correct: false } }));
    show();
    await screen.findByTestId('void-envelope');
    expect(screen.queryByTestId('correct-recipients-open')).toBeNull();
  });

  it('a recipient who acted is read-only; one who has not can be changed or removed', async () => {
    detail.mockResolvedValue(env());
    await open();
    expect(screen.getByTestId('correct-readonly-s1')).toHaveTextContent('can’t be changed');
    expect(screen.queryByTestId('correct-name-s1')).toBeNull();
    expect(screen.queryByTestId('correct-remove-s1')).toBeNull();
    expect(screen.getByTestId('correct-name-s2')).toBeEnabled();
    expect(screen.getByTestId('correct-remove-s2')).toBeInTheDocument();
  });

  it('nothing changed: the shared refusal copy, and no request', async () => {
    detail.mockResolvedValue(env());
    await open();
    fireEvent.click(screen.getByTestId('correct-continue'));
    expect(await screen.findByText(CORRECTION_REFUSAL_COPY.no_changes)).toBeInTheDocument();
    expect(correct).not.toHaveBeenCalled();
  });

  it('change a name and email: the summary says who changes, Correct sends If-Match and reloads', async () => {
    const after = env({ revision: 8, recipients: [rcp(1, { status: 'SIGNED', can_correct: false }), rcp(2, { name: 'Jane Roe', email: 'jane@example.com' })] });
    detail.mockResolvedValueOnce(env()).mockResolvedValue(after);
    correct.mockResolvedValue(after);
    await open();
    fireEvent.change(screen.getByTestId('correct-name-s2'), { target: { value: 'Jane Roe' } });
    fireEvent.change(screen.getByTestId('correct-email-s2'), { target: { value: 'jane@example.com' } });
    fireEvent.click(screen.getByTestId('correct-continue'));
    const changed = await screen.findByTestId('summary-changed');
    expect(changed).toHaveTextContent('Change Signer 2 (s2@example.com) to Jane Roe (jane@example.com)');
    fireEvent.click(screen.getByTestId('confirm-correct'));
    await waitFor(() =>
      expect(correct).toHaveBeenCalledWith('env-00000001', '"env-00000001.7"', [{ op: 'change', signer_id: 's2', name: 'Jane Roe', email: 'jane@example.com' }]),
    );
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Recipients corrected'));
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('correct-recipients')).toBeNull();
  });

  it('remove: the summary lists the removed person', async () => {
    detail.mockResolvedValue(env({ recipients: [rcp(1), rcp(2)] }));
    correct.mockResolvedValue(env());
    await open();
    fireEvent.click(screen.getByTestId('correct-remove-s2'));
    expect(screen.getByTestId('correct-readonly-s2')).toHaveTextContent('Will be removed');
    fireEvent.click(screen.getByTestId('correct-continue'));
    expect(await screen.findByTestId('summary-removed')).toHaveTextContent('Remove Signer 2');
    fireEvent.click(screen.getByTestId('confirm-correct'));
    await waitFor(() => expect(correct).toHaveBeenCalledWith('env-00000001', '"env-00000001.7"', [{ op: 'remove', signer_id: 's2' }]));
  });

  it('removing the only person left to sign is refused before sending (shared rule)', async () => {
    detail.mockResolvedValue(env());
    await open();
    fireEvent.click(screen.getByTestId('correct-remove-s2'));
    fireEvent.click(screen.getByTestId('correct-continue'));
    expect(await screen.findByText(CORRECTION_REFUSAL_COPY.nothing_left_to_sign)).toBeInTheDocument();
    expect(correct).not.toHaveBeenCalled();
  });

  it('an added signer needs fields: no signature is refused; with one, the add carries the fields without signer_id', async () => {
    detail.mockResolvedValue(env());
    correct.mockResolvedValue(env());
    await open();
    fireEvent.click(screen.getByTestId('correct-add-signer'));
    fireEvent.change(screen.getByTestId('added-name'), { target: { value: 'Sam New' } });
    fireEvent.change(screen.getByTestId('added-email'), { target: { value: 'sam@example.com' } });
    fireEvent.click(screen.getByTestId('correct-continue'));
    // Only the new signer is offered in the field editor.
    expect(await screen.findByTestId('stub-assignees')).toHaveTextContent(/^Sam New$/);
    fireEvent.click(screen.getByText('place text'));
    fireEvent.click(screen.getByTestId('correct-fields-continue'));
    expect(await screen.findByText(CORRECTION_REFUSAL_COPY.added_signer_needs_signature)).toBeInTheDocument();
    fireEvent.click(screen.getByText('place signature'));
    fireEvent.click(screen.getByTestId('correct-fields-continue'));
    expect(await screen.findByTestId('summary-added')).toHaveTextContent('Add Sam New (sam@example.com) · Signs · 2 fields');
    fireEvent.click(screen.getByTestId('confirm-correct'));
    await waitFor(() => expect(correct).toHaveBeenCalledTimes(1));
    const ops = correct.mock.calls[0]![2] as Array<{ op: string; recipient: { name: string; recipient_kind: string; fields: Array<Record<string, unknown>> } }>;
    expect(ops).toHaveLength(1);
    expect(ops[0]!.op).toBe('add');
    expect(ops[0]!.recipient).toMatchObject({ name: 'Sam New', email: 'sam@example.com', recipient_kind: 'SIGNER' });
    expect(ops[0]!.recipient.fields.map((f) => f['field_type'])).toEqual(['TEXT', 'SIGNATURE']);
    for (const f of ops[0]!.recipient.fields) {
      expect(f).not.toHaveProperty('signer_id');
      expect(f).toMatchObject({ envelope_document_id: 'doc-1', page_number: 0 });
    }
  });

  it('an added copy recipient skips the field step and has no fields', async () => {
    detail.mockResolvedValue(env());
    correct.mockResolvedValue(env());
    await open();
    fireEvent.click(screen.getByTestId('correct-add-copy'));
    fireEvent.change(screen.getByTestId('added-name'), { target: { value: 'Cc Person' } });
    fireEvent.change(screen.getByTestId('added-email'), { target: { value: 'cc@example.com' } });
    fireEvent.click(screen.getByTestId('correct-continue'));
    expect(await screen.findByTestId('summary-added')).toHaveTextContent('Add Cc Person (cc@example.com) · Receives a copy');
    expect(screen.queryByTestId('field-editor-stub')).toBeNull();
    fireEvent.click(screen.getByTestId('confirm-correct'));
    await waitFor(() =>
      expect(correct).toHaveBeenCalledWith('env-00000001', '"env-00000001.7"', [
        { op: 'add', recipient: { name: 'Cc Person', email: 'cc@example.com', recipient_kind: 'RECEIVES_COPY', copy_delivery: 'ON_COMPLETION' } },
      ]),
    );
  });

  it('a refusal from the server shows the shared copy for its reason and keeps the editor open', async () => {
    detail.mockResolvedValue(env());
    correct.mockRejectedValue(new ApiError(409, 'x', 'ENVELOPE_ILLEGAL_TRANSITION', { reason: 'recipient_has_acted', signer_id: 's2' }));
    await open();
    fireEvent.change(screen.getByTestId('correct-name-s2'), { target: { value: 'Jane Roe' } });
    fireEvent.click(screen.getByTestId('correct-continue'));
    fireEvent.click(await screen.findByTestId('confirm-correct'));
    expect(await screen.findByText(CORRECTION_REFUSAL_COPY.recipient_has_acted)).toBeInTheDocument();
    expect(screen.getByTestId('correct-recipients')).toBeInTheDocument();
  });

  it('412: says the envelope changed and shows the latest version', async () => {
    detail.mockResolvedValue(env());
    correct.mockRejectedValue(new ApiError(412, 'x', 'INVALID_REQUEST', { reason: 'revision_mismatch', current_revision: 9 }));
    await open();
    fireEvent.change(screen.getByTestId('correct-name-s2'), { target: { value: 'Jane Roe' } });
    fireEvent.click(screen.getByTestId('correct-continue'));
    fireEvent.click(await screen.findByTestId('confirm-correct'));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(ENVELOPE_CHANGED));
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('correct-recipients')).toBeNull();
  });

  it('a removed recipient is listed as removed (not as a pending signer) and the changes are listed', async () => {
    detail.mockResolvedValue(
      env({
        recipients: [rcp(2, { name: 'Jane Roe' }), rcp(3, { name: 'Removed Row', status: 'REMOVED' })],
        corrections: [
          { signer_id: 's2', operation: 'CHANGED', from_name: 'Signer 2', from_email: 's2@example.com', to_name: 'Jane Roe', to_email: 's2@example.com', corrected_at: '2026-10-21T00:00:00Z' },
          { signer_id: 's9', operation: 'REMOVED', from_name: 'Old Person', from_email: 'old@example.com', to_name: null, to_email: null, corrected_at: '2026-10-21T00:00:00Z' },
        ],
      }),
    );
    show();
    const removed = await screen.findByTestId('removed-s9');
    expect(removed).toHaveTextContent('Old Person');
    expect(removed).toHaveTextContent('Removed by the sender');
    expect(within(removed).getByText('Removed')).toBeInTheDocument();
    // A REMOVED row the server still lists is never shown as someone who signs.
    expect(screen.queryByText('Removed Row')).toBeNull();
    expect(screen.getByText('0 of 1 signed')).toBeInTheDocument();
    const rows = screen.getAllByTestId('correction-row');
    expect(rows[0]).toHaveTextContent('Signer 2 → Jane Roe');
    expect(rows[1]).toHaveTextContent('Removed Old Person');
  });
});

// SIGN-CORRECT-1 A2 (LOCKED 2026-12-10) — pause signing while correcting.
describe('EnvelopeDetail — correction pause (SIGN-CORRECT-1 A2)', () => {
  it('opening the editor starts the pause; Cancel ends it', async () => {
    detail.mockResolvedValue(env());
    await open();
    expect(startCorrection).toHaveBeenCalledWith('env-00000001');
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    await waitFor(() => expect(cancelCorrection).toHaveBeenCalledWith('env-00000001'));
    expect(screen.queryByTestId('correct-recipients')).toBeNull();
  });

  it('someone else correcting: the editor does not open and the page says who', async () => {
    detail.mockResolvedValue(env());
    startCorrection.mockRejectedValueOnce(
      new ApiError(409, 'Priya Nair is correcting this envelope. Try again when they finish.', 'ENVELOPE_ILLEGAL_TRANSITION', { reason: 'correction_paused_by_other', paused_by_name: 'Priya Nair' }),
    );
    show();
    fireEvent.click(await screen.findByTestId('correct-recipients-open'));
    expect(await screen.findByText(/is correcting this envelope/)).toBeInTheDocument();
    expect(screen.queryByTestId('correct-recipients')).toBeNull();
  });

  it('a live pause shows "Correcting · by …" on the envelope page', async () => {
    detail.mockResolvedValue(env({ correction: { paused_by: 'u-2', paused_by_name: 'Priya Nair', paused_at: '2026-12-10T15:00:00Z', until: '2026-12-10T15:15:00Z' } }));
    show();
    expect(await screen.findByTestId('correction-paused')).toHaveTextContent('Correcting · by Priya Nair · signing paused until');
    // Not a Sign admin here (manage_all false): no End correction.
    expect(screen.queryByTestId('correction-end')).toBeNull();
  });
});

// SIGN-CORRECT-1 A3 (LOCKED eeefb38c) — activity holds the pause; a warning at 13 idle minutes;
// the envelope page keeps the notice current.
describe('EnvelopeDetail — an idle editor stops holding the pause (SIGN-CORRECT-1 A3)', () => {
  afterEach(() => vi.useRealTimers());
  const tick = async (minutes: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(minutes * 60_000);
    });
  };

  it('no heartbeat while idle; one after typing; the warning at 13 idle minutes; Keep correcting renews', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    detail.mockResolvedValue(env());
    await open();
    heartbeat.mockClear();
    await tick(3);
    expect(heartbeat).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByTestId('correct-recipients'), { key: 'a' });
    await tick(1);
    expect(heartbeat).toHaveBeenCalledTimes(1);
    await tick(13);
    expect(heartbeat).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('correction-idle-warning')).toHaveTextContent(CORRECTION_IDLE_WARNING_COPY);
    fireEvent.click(screen.getByTestId('correction-keep'));
    expect(screen.queryByTestId('correction-idle-warning')).toBeNull();
    await tick(1);
    expect(heartbeat).toHaveBeenCalledTimes(2);
  });

  it('activity after the pause ended: the editor closes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    detail.mockResolvedValue(env());
    await open();
    heartbeat.mockRejectedValueOnce(new ApiError(409, 'ended', 'ENVELOPE_ILLEGAL_TRANSITION', { reason: 'correction_pause_ended' }));
    fireEvent.pointerDown(screen.getByTestId('correct-recipients'));
    await tick(1);
    await waitFor(() => expect(screen.queryByTestId('correct-recipients')).toBeNull());
  });

  it('the envelope page re-reads while a pause is shown, and the notice goes away when it ends', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const paused = env({ correction: { paused_by: 'u-2', paused_by_name: 'Priya Nair', paused_at: '2026-12-10T15:00:00Z', until: '2026-12-10T15:15:00Z' } });
    detail.mockResolvedValueOnce(paused).mockResolvedValue(env({ correction: null }));
    show();
    expect(await screen.findByTestId('correction-paused')).toBeInTheDocument();
    await tick(1);
    await waitFor(() => expect(screen.queryByTestId('correction-paused')).toBeNull());
  });
});

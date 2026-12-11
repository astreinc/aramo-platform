// SIGN-CORRECT-1 (LOCKED 6cb97ccd) §5 "Web and app: component tests for the editor in correction
// mode, the confirm summary and refusal copy" + A1 (LOCKED 6bd04541): who has acted is read-only,
// remove / change / add, an added signer needs a signature field placed with the field editor in
// correction mode (existing fields read-only), the confirm summary, the shared refusal copy and 412.
import { CORRECTION_REFUSAL_COPY, type CorrectionOperation } from '@aramo/sign-client';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { View } from 'react-native';

import { ApiError } from '../../../api/errors';
import { refusalMessage } from '../../../api/refusalMessages';
import type { WorkspaceClient } from '../../../api/workspaceClient';
import type { SenderEnvelopeDetail } from '../../inbox/types';
import { cancelCorrection, heartbeatCorrection, startCorrection, correctEnvelope, correctionRefusalText, type CorrectOutcome } from '../correctApi';
import { CorrectionFlow } from '../CorrectionFlow';
import { buildOperations, correctionSummary, initialCorrectionDraft } from '../correctionModel';

jest.mock('../../editor/PdfPageView', () => ({
  PdfPageView: ({ children }: { children: React.ReactNode }) => {
    const { View: V } = jest.requireActual('react-native');
    return <V style={{ width: 300, height: 400 }}>{children}</V>;
  },
}));
// The first render of the editor in a fresh worker is slow under jest-expo.
jest.setTimeout(30_000);

const PAGE = { width: 612, height: 792 };
const ANN = 'a0000000-0000-7000-8000-000000000001';
const BEN = 'a0000000-0000-7000-8000-000000000002';
const DAN = 'a0000000-0000-7000-8000-000000000003';
const CAT = 'a0000000-0000-7000-8000-000000000004';
const DOC = 'd0000000-0000-7000-8000-000000000001';
const FIELD = 'f0000000-0000-7000-8000-000000000001';

function recipient(id: string, name: string, email: string, status: string, order: number, kind = 'SIGNER') {
  return {
    id,
    name,
    email,
    status,
    signing_order: order,
    recipient_kind: kind,
    copy_delivery: kind === 'RECEIVES_COPY' ? 'ON_COMPLETION' : null,
    assigned_to_me: false,
    viewed_at: null,
    signed_at: status === 'SIGNED' ? '2026-11-30T10:00:00.000Z' : null,
    declined_at: null,
    decline_reason: null,
    can_remind: false,
    reminder_available_at: null,
    can_correct: status === 'PENDING' || status === 'VIEWED',
  };
}

function detail(): SenderEnvelopeDetail {
  return {
    id: 'e0000000-0000-7000-8000-000000000001',
    subject: 'Lease',
    status: 'IN_PROGRESS',
    editable: false,
    revision: 7,
    routing_mode: 'PARALLEL',
    mode: 'REQUEST',
    documents: [
      { id: DOC, title: 'Lease', ordinal: 1, content_type: 'application/pdf', byte_size: 1000, source_sha256: 'x', field_count: 1, page_count: 1, pages: [PAGE] },
    ],
    recipients: [
      recipient(ANN, 'Ann Park', 'ann@example.com', 'SIGNED', 1),
      recipient(BEN, 'Ben Lee', 'ben@example.com', 'PENDING', 2),
      recipient(DAN, 'Dan Cho', 'dan@example.com', 'VIEWED', 3),
      recipient(CAT, 'Cat Diaz', 'cat@example.com', 'PENDING', 4, 'RECEIVES_COPY'),
    ],
    fields: [{ id: FIELD, envelope_document_id: DOC, signer_id: ANN, field_type: 'SIGNATURE', page_number: 0, x: 72, y: 100, width: 180, height: 40, required: true, filled: true }],
    actions: { correct: true },
    corrections: [],
  } as unknown as SenderEnvelopeDetail;
}

function open(onSubmit: (ops: readonly CorrectionOperation[]) => Promise<CorrectOutcome>, env: SenderEnvelopeDetail = detail()) {
  const onCorrected = jest.fn();
  const onStale = jest.fn();
  const onCancel = jest.fn();
  render(
    <View style={{ flex: 1 }}>
      <CorrectionFlow
        detail={env}
        online
        loadAsset={async () => ({ base64: 'AAAA', pages: [PAGE] })}
        onSubmit={onSubmit}
        onCorrected={onCorrected}
        onStale={onStale}
        onCancel={onCancel}
      />
    </View>,
  );
  return { onCorrected, onStale, onCancel };
}

const submitter = () => jest.fn<Promise<CorrectOutcome>, [readonly CorrectionOperation[]]>(corrected);
const corrected = (): Promise<CorrectOutcome> => Promise.resolve({ kind: 'corrected', value: { detail: detail(), etag: '"e.8"' } });

describe('CorrectionFlow — recipients', () => {
  it('a recipient who has acted is read-only; one who has not can be edited', () => {
    open(corrected);
    expect(screen.getByTestId(`correct-readonly-${ANN}`)).toBeTruthy();
    expect(screen.getByText('Signed · This person has already signed or declined, so they can’t be changed.')).toBeTruthy();
    expect(screen.queryByTestId(`correct-name-${ANN}`)).toBeNull();
    expect(screen.queryByTestId(`correct-remove-${ANN}`)).toBeNull();
    expect(screen.getByTestId(`correct-name-${BEN}`)).toBeTruthy();
    expect(screen.getByTestId(`correct-email-${DAN}`)).toBeTruthy();
    // A copy recipient who has not acted can be corrected too.
    expect(screen.getByTestId(`correct-remove-${CAT}`)).toBeTruthy();
  });

  it('removes a recipient: the summary says so and "Correct" sends one remove operation', async () => {
    const onSubmit = submitter();
    const { onCorrected } = open(onSubmit);
    fireEvent.press(screen.getByTestId(`correct-remove-${BEN}`));
    expect(screen.getByText('Will be removed')).toBeTruthy();
    fireEvent.press(screen.getByTestId('correct-next'));
    expect(screen.getByTestId('correct-confirm-step')).toBeTruthy();
    expect(screen.getByTestId('correct-summary-0').props.children).toBe('Remove Ben Lee (ben@example.com)');
    fireEvent.press(screen.getByTestId('correct-confirm'));
    await waitFor(() => expect(onCorrected).toHaveBeenCalled());
    expect(onSubmit).toHaveBeenCalledWith([{ op: 'remove', signer_id: BEN }]);
  });

  it('changes a name and email: only the changed members are sent', async () => {
    const onSubmit = submitter();
    open(onSubmit);
    fireEvent.changeText(screen.getByTestId(`correct-email-${BEN}`), 'ben.lin@example.com');
    fireEvent.changeText(screen.getByTestId(`correct-name-${BEN}`), 'Ben  Lin');
    fireEvent.press(screen.getByTestId('correct-next'));
    expect(screen.getByTestId('correct-summary-0').props.children).toBe('Change Ben Lee (ben@example.com) to Ben Lin (ben.lin@example.com)');
    fireEvent.press(screen.getByTestId('correct-confirm'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]![0]).toEqual([{ op: 'change', signer_id: BEN, name: 'Ben Lin', email: 'ben.lin@example.com' }]);
  });

  it('the shared rule refuses before sending, with the shared words', () => {
    const onSubmit = submitter();
    open(onSubmit);
    // Nothing changed yet.
    fireEvent.press(screen.getByTestId('correct-next'));
    expect(screen.getByText(CORRECTION_REFUSAL_COPY.no_changes)).toBeTruthy();
    // Removing everyone who has not signed would leave nobody to sign.
    fireEvent.press(screen.getByTestId(`correct-remove-${BEN}`));
    fireEvent.press(screen.getByTestId(`correct-remove-${DAN}`));
    fireEvent.press(screen.getByTestId('correct-next'));
    expect(screen.getByText(CORRECTION_REFUSAL_COPY.nothing_left_to_sign)).toBeTruthy();
    // A duplicate email.
    fireEvent.press(screen.getByTestId(`correct-undo-${BEN}`));
    fireEvent.press(screen.getByTestId(`correct-undo-${DAN}`));
    fireEvent.changeText(screen.getByTestId(`correct-email-${BEN}`), 'dan@example.com');
    fireEvent.press(screen.getByTestId('correct-next'));
    expect(screen.getByText(CORRECTION_REFUSAL_COPY.duplicate_email)).toBeTruthy();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('adds a copy recipient after everyone else, with no fields and no fields step', async () => {
    const onSubmit = submitter();
    open(onSubmit);
    fireEvent.press(screen.getByTestId('correct-add-copy'));
    fireEvent.changeText(screen.getByTestId('correct-added-name-new-1'), 'Eve Ray');
    fireEvent.changeText(screen.getByTestId('correct-added-email-new-1'), 'eve@example.com');
    fireEvent.press(screen.getByTestId('correct-next'));
    expect(screen.queryByTestId('correct-fields-step')).toBeNull();
    expect(screen.getByTestId('correct-summary-0').props.children).toBe('Add Eve Ray (eve@example.com) · receives a copy');
    fireEvent.press(screen.getByTestId('correct-confirm'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]![0]).toEqual([{ op: 'add', recipient: { name: 'Eve Ray', email: 'eve@example.com', recipient_kind: 'RECEIVES_COPY' } }]);
  });
});

describe('CorrectionFlow — autofill (UAT 2026-12-07)', () => {
  it('every name and email box for another person has autofill off', () => {
    open(corrected);
    fireEvent.press(screen.getByTestId('correct-add-signer'));
    for (const id of [`correct-name-${BEN}`, `correct-email-${BEN}`, `correct-email-${DAN}`, 'correct-added-name-new-1', 'correct-added-email-new-1']) {
      const box = screen.getByTestId(id);
      expect(box.props.importantForAutofill).toBe('no');
      expect(box.props.autoComplete).toBe('off');
    }
  });

  it('typing the added signer’s email never changes an existing person’s email', async () => {
    const onSubmit = submitter();
    open(onSubmit);
    fireEvent.press(screen.getByTestId('correct-add-signer'));
    fireEvent.changeText(screen.getByTestId('correct-added-name-new-1'), 'Eve Ray');
    fireEvent.changeText(screen.getByTestId('correct-added-email-new-1'), 'eve@example.com');
    expect(screen.getByTestId(`correct-email-${BEN}`).props.value).toBe('ben@example.com');
    expect(screen.getByTestId(`correct-email-${DAN}`).props.value).toBe('dan@example.com');
  });
});

describe('CorrectionFlow — an added signer places fields (A1)', () => {
  it('existing fields are read-only, and a signature field is required before confirming', async () => {
    const onSubmit = submitter();
    open(onSubmit);
    fireEvent.press(screen.getByTestId('correct-add-signer'));
    fireEvent.changeText(screen.getByTestId('correct-added-name-new-1'), 'Eve Ray');
    fireEvent.changeText(screen.getByTestId('correct-added-email-new-1'), 'eve@example.com');
    fireEvent.press(screen.getByTestId('correct-next'));
    expect(screen.getByTestId('correct-fields-step')).toBeTruthy();
    await act(async () => {});
    // Ann's signature field is drawn, read-only (not selectable, not in the editor's state).
    const locked = await screen.findByTestId(`locked-field-${FIELD}`);
    expect(locked.props.pointerEvents).toBe('none');
    expect(screen.getByLabelText('Signature field, already placed, can’t be changed')).toBeTruthy();
    // Only the added signer can get fields.
    expect(screen.getByLabelText('Eve Ray, 0 fields')).toBeTruthy();
    expect(screen.queryByLabelText(/^Ann Park, /)).toBeNull();
    // Continue without a signature: the shared refusal.
    fireEvent.press(screen.getByTestId('correct-fields-next'));
    expect(screen.getByText(CORRECTION_REFUSAL_COPY.added_signer_needs_signature)).toBeTruthy();
    // Place a signature for Eve.
    fireEvent.press(screen.getByLabelText('Signature field'));
    fireEvent.press(screen.getByText('Place at center'));
    await waitFor(() => expect(screen.getByLabelText('Eve Ray, 1 fields')).toBeTruthy());
    fireEvent.press(screen.getByTestId('correct-fields-next'));
    expect(screen.getByTestId('correct-summary-0').props.children).toBe('Add Eve Ray (eve@example.com) · signs · 1 field');
    fireEvent.press(screen.getByTestId('correct-confirm'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    const [op] = onSubmit.mock.calls[0]![0];
    expect(op).toMatchObject({ op: 'add', recipient: { name: 'Eve Ray', email: 'eve@example.com', recipient_kind: 'SIGNER' } });
    const fields = (op as unknown as { recipient: { fields: Record<string, unknown>[] } }).recipient.fields;
    expect(fields).toHaveLength(1);
    expect(fields[0]).toMatchObject({ envelope_document_id: DOC, field_type: 'SIGNATURE', page_number: 0, required: true });
    // The draft field shape without signer_id (the server binds it to the new recipient).
    expect(fields[0]).not.toHaveProperty('signer_id');
  });
});

describe('CorrectionFlow — the server’s answer', () => {
  it('a refusal shows the shared correction words and keeps the summary', async () => {
    open(async () => ({ kind: 'refused', message: correctionRefusalText('recipient_has_acted', 'ESIGN_CORRECTION_REFUSED') }));
    fireEvent.press(screen.getByTestId(`correct-remove-${BEN}`));
    fireEvent.press(screen.getByTestId('correct-next'));
    fireEvent.press(screen.getByTestId('correct-confirm'));
    await waitFor(() => expect(screen.getByText(CORRECTION_REFUSAL_COPY.recipient_has_acted)).toBeTruthy());
    expect(screen.getByTestId('correct-confirm-step')).toBeTruthy();
  });

  it('a 412 says the envelope changed and asks the screen to reload it', async () => {
    const { onStale, onCorrected } = open(async () => ({ kind: 'stale' }));
    fireEvent.press(screen.getByTestId(`correct-remove-${BEN}`));
    fireEvent.press(screen.getByTestId('correct-next'));
    fireEvent.press(screen.getByTestId('correct-confirm'));
    await waitFor(() => expect(onStale).toHaveBeenCalledTimes(1));
    expect(screen.getByText(refusalMessage({ reason: 'revision_mismatch', code: 'revision_mismatch' }))).toBeTruthy();
    expect(onCorrected).not.toHaveBeenCalled();
  });
});

describe('correctEnvelope', () => {
  function workspaceThat(call: jest.Mock): WorkspaceClient {
    return { callWithMeta: call } as unknown as WorkspaceClient;
  }
  const current = { detail: detail(), etag: '"e0000000-0000-7000-8000-000000000001.7"' };
  const ops: CorrectionOperation[] = [{ op: 'remove', signer_id: BEN }];

  it('POSTs the operations with If-Match and returns the corrected envelope', async () => {
    const call = jest.fn(async () => ({ data: detail(), etag: '"e.8"' }));
    const out = await correctEnvelope(workspaceThat(call), current, ops);
    expect(out.kind).toBe('corrected');
    expect(call).toHaveBeenCalledWith('/v1/sign/sender/envelopes/{id}/correct', 'post', {
      path: { id: current.detail.id },
      body: { operations: ops },
      ifMatch: current.etag,
    });
  });

  it('a 412 is stale (never resubmitted)', async () => {
    const call = jest.fn(async () => {
      throw new ApiError({ status: 412, code: 'PRECONDITION_FAILED', reason: 'revision_mismatch' });
    });
    expect(await correctEnvelope(workspaceThat(call), current, ops)).toEqual({ kind: 'stale' });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('a refusal reads the shared correction copy for its reason', async () => {
    const call = jest.fn(async () => {
      throw new ApiError({ status: 409, code: 'ESIGN_CORRECTION_REFUSED', reason: 'duplicate_email' });
    });
    expect(await correctEnvelope(workspaceThat(call), current, ops)).toEqual({ kind: 'refused', message: CORRECTION_REFUSAL_COPY.duplicate_email });
  });
});

describe('correction model', () => {
  it('builds nothing for an untouched draft and leaves acted recipients out', () => {
    const d = detail();
    const draft = initialCorrectionDraft(d);
    expect(Object.keys(draft.edits).sort()).toEqual([BEN, DAN, CAT].sort());
    expect(buildOperations(d, draft, () => null)).toEqual([]);
    expect(correctionSummary(d, draft)).toEqual([]);
  });
});

// SIGN-CORRECT-1 A2 (LOCKED 2026-12-10) — pause signing while correcting.
describe('correction pause calls', () => {
  const ws = (call: jest.Mock, meta?: jest.Mock) => ({ call, callWithMeta: meta ?? call }) as unknown as WorkspaceClient;

  it('start returns the envelope as of the pause (with its ETag)', async () => {
    const meta = jest.fn(async () => ({ data: detail(), etag: '"e.9"' }));
    const out = await startCorrection(ws(jest.fn(), meta), 'e1');
    expect(out).toEqual({ kind: 'started', value: { detail: detail(), etag: '"e.9"' } });
    expect(meta).toHaveBeenCalledWith('/v1/sign/sender/envelopes/{id}/correction/start', 'post', { path: { id: 'e1' } });
  });

  it('start while someone else corrects says who', async () => {
    const meta = jest.fn(async () => {
      throw new ApiError({ status: 409, code: 'ENVELOPE_ILLEGAL_TRANSITION', reason: 'correction_paused_by_other', details: { paused_by_name: 'Priya Nair' } });
    });
    expect(await startCorrection(ws(jest.fn(), meta), 'e1')).toEqual({ kind: 'refused', message: 'Priya Nair is correcting this envelope. Try again when they finish.' });
  });

  it('heartbeat: alive, or ended when the pause already ended', async () => {
    expect(await heartbeatCorrection(ws(jest.fn(async () => ({ until: 'x' }))), 'e1')).toBe('alive');
    const ended = jest.fn(async () => {
      throw new ApiError({ status: 409, code: 'ENVELOPE_ILLEGAL_TRANSITION', reason: 'correction_pause_ended' });
    });
    expect(await heartbeatCorrection(ws(ended), 'e1')).toBe('ended');
  });

  it('cancel never throws', async () => {
    const fail = jest.fn(async () => {
      throw new ApiError({ status: 500, code: 'INTERNAL', reason: 'unknown' });
    });
    await expect(cancelCorrection(ws(fail), 'e1')).resolves.toBeUndefined();
    expect(fail).toHaveBeenCalledWith('/v1/sign/sender/envelopes/{id}/correction/cancel', 'post', { path: { id: 'e1' } });
  });
});

// SIGN-CORRECT-1 A3 (LOCKED eeefb38c) — every change in the editor is activity that holds the pause.
describe('CorrectionFlow — activity (A3)', () => {
  it('reports activity on open and on each change', () => {
    const onActivity = jest.fn();
    render(
      <View style={{ flex: 1 }}>
        <CorrectionFlow
          detail={detail()}
          online
          loadAsset={async () => ({ base64: 'AAAA', pages: [PAGE] })}
          onSubmit={corrected}
          onCorrected={jest.fn()}
          onStale={jest.fn()}
          onCancel={jest.fn()}
          onActivity={onActivity}
        />
      </View>,
    );
    expect(onActivity).toHaveBeenCalledTimes(1);
    fireEvent.changeText(screen.getByTestId(`correct-name-${BEN}`), 'Ben Lin');
    expect(onActivity).toHaveBeenCalledTimes(2);
    fireEvent.press(screen.getByTestId(`correct-remove-${DAN}`));
    expect(onActivity).toHaveBeenCalledTimes(3);
  });
});

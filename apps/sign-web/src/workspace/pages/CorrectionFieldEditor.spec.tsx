import { act, render, waitFor } from '@testing-library/react';
import { loadPdf } from '@aramo/document-templates-web/pdf';
import type { PlacedField } from '@aramo/field-placement-web';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EnvelopeDetail } from '../api';

// SIGN-CORRECT-1 A1 (LOCKED 6bd04541) A1-2 — the shared field editor in correction mode: every
// field already on the envelope is locked and comes back if deleted; only the new people are
// offered; only the new people's fields leave the editor; no sender-filled values.

vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), fetchSourcePdf: vi.fn(async () => new Uint8Array([1])) }));
vi.mock('@aramo/document-templates-web/pdf', async (importOriginal) => ({ ...(await importOriginal<object>()), loadPdf: vi.fn() }));
const seen: Array<Record<string, unknown>> = [];
vi.mock('@aramo/field-placement-web', async (orig) => ({
  ...(await orig<object>()),
  PlacementEditor: (props: Record<string, unknown>) => {
    seen.push(props);
    return null;
  },
}));

import { CorrectionFieldEditor } from './CorrectionFieldEditor';

const env = {
  id: 'env-1',
  mode: 'standard',
  documents: [{ id: 'doc-1', title: 'Offer' }],
  fields: [{ id: 'fld-1', field_key: 'key-1', envelope_document_id: 'doc-1', signer_id: 's1', field_type: 'SIGNATURE', page_number: 0, x: 72, y: 100, width: 180, height: 40, required: true, filled: false }],
} as unknown as EnvelopeDetail;
const last = () => seen[seen.length - 1]!;

afterEach(() => {
  seen.length = 0;
  vi.clearAllMocks();
});

describe('CorrectionFieldEditor (SIGN-CORRECT-1 A1-2)', () => {
  it('existing fields are locked, only the new signer is offered, and only new fields are reported', async () => {
    vi.mocked(loadPdf).mockResolvedValue({ pages: [{ width: 612, height: 792 }], render: async () => undefined, destroy: () => undefined } as never);
    const onChange = vi.fn();
    render(<CorrectionFieldEditor env={env} assignees={[{ id: 'new-1', label: 'Sam New' }]} value={[]} onChange={onChange} />);
    await waitFor(() => expect((last()['fields'] as PlacedField[]).length).toBe(1));
    const existing = (last()['fields'] as PlacedField[])[0]!;
    expect(existing).toMatchObject({ id: 'key-1', assignee: 's1', locked: true });
    expect(last()['assignees']).toEqual([{ id: 'new-1', label: 'Sam New' }]);
    expect((last()['capabilities'] as { senderValues: boolean }).senderValues).toBe(false);

    const added = { ...existing, id: 'n-1', assignee: 'new-1', locked: undefined } as PlacedField;
    act(() => (last()['onChange'] as (f: readonly PlacedField[]) => void)([existing, added]));
    expect(onChange).toHaveBeenLastCalledWith([added]);

    // Deleting an existing field puts it back (fields after send are not changed).
    const resetBefore = last()['resetKey'];
    act(() => (last()['onChange'] as (f: readonly PlacedField[]) => void)([added]));
    expect(onChange).toHaveBeenLastCalledWith([added]);
    await waitFor(() => expect(last()['resetKey']).not.toBe(resetBefore));
    expect((last()['fields'] as PlacedField[]).map((f) => f.id)).toEqual(['key-1', 'n-1']);
  });
});

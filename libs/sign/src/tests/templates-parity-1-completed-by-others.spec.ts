import { describe, expect, it } from 'vitest';

import { completedByOthers } from '../lib/esign.service.js';

// TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 7b, ruling L-5 — a later signer sees the values of
// recipients who have SIGNED (never in-flight, never DECLINED), after each recipient's own
// visibility rules, as a separate list (never mixed into the caller's fields).

const ME = 'me';
const FILLED = new Date('2026-12-01T00:00:00.000Z');
const field = (id: string, signer_id: string | null, over: Record<string, unknown> = {}) => ({
  id,
  signer_id,
  field_type: 'TEXT',
  page_number: 0,
  x: 72,
  y: 100,
  width: 200,
  height: 22,
  value: `${id}-value`,
  filled_at: FILLED,
  label: null,
  font_size: null,
  options: null,
  field_key: id,
  condition: null,
  ...over,
});

function envelope(statuses: Record<string, string>, fields: ReturnType<typeof field>[]) {
  return { signers: Object.entries(statuses).map(([id, status]) => ({ id, status })), documents: [{ id: 'd1', fields }] };
}

describe('completedByOthers', () => {
  it('returns only SIGNED recipients’ stored values, never mine, a viewing or a DECLINED recipient’s', () => {
    const out = completedByOthers(
      envelope({ me: 'VIEWED', a: 'SIGNED', b: 'VIEWED', c: 'DECLINED', d: 'PENDING' }, [
        field('mine', ME),
        field('a1', 'a', { field_type: 'SIGNATURE', value: 'data:image/png;base64,AAAA', y: 300 }),
        field('a2', 'a', { field_type: 'CHECKBOX', value: 'true', y: 200 }),
        field('b1', 'b'),
        field('c1', 'c'),
        field('d1', 'd'),
        field('unbound', null),
      ]),
      ME,
    );
    expect(out.map((f) => f.field_id)).toEqual(['a2', 'a1']);
    expect(out[0]).toEqual({ field_id: 'a2', document_id: 'd1', field_type: 'CHECKBOX', page_number: 0, x: 72, y: 200, width: 200, height: 22, value: 'true', label: null, font_size: null, options: null });
    expect(out[1]?.value).toBe('data:image/png;base64,AAAA');
  });

  it("applies each recipient's own visibility rules and leaves out empty values and payments", () => {
    const out = completedByOthers(
      envelope({ me: 'VIEWED', a: 'SIGNED' }, [
        field('trigger', 'a', { field_type: 'CHECKBOX', value: 'false' }),
        field('dependent', 'a', { condition: { trigger_key: 'trigger', when: 'checked' } }),
        field('empty', 'a', { value: null, filled_at: null }),
        field('pay', 'a', { field_type: 'PAYMENT', value: 'paid' }),
        field('shown', 'a'),
      ]),
      ME,
    );
    expect(out.map((f) => f.field_id).sort()).toEqual(['shown', 'trigger']);
  });

  it('is empty while nobody else has signed', () => {
    expect(completedByOthers(envelope({ me: 'VIEWED', a: 'VIEWED' }, [field('a1', 'a')]), ME)).toEqual([]);
  });
});

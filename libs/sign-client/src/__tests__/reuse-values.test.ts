// Runs under vitest and mobile Jest (globals only).
import {
  REUSABLE_FIELD_TYPES,
  REUSE_OFFER_COPY,
  isFromLastCopy,
  pendingReuseValues,
  reusableValues,
  reuseBannerShown,
  reuseOfferDate,
  type ReuseOffer,
  type ReuseSourceField,
  type ReuseTargetField,
} from '../index.js';

// SIGN-REUSE-VALUES-1 (LOCKED 683e3565) L-1 — the one matching rule: field_key + field_type,
// the allowed types, the value rules and the visibility rule.

const src = (field_key: string | null, field_type: string, value: string | null, extra: Partial<ReuseSourceField> = {}): ReuseSourceField => ({ field_key, field_type, value, ...extra });
const tgt = (field_id: string, field_key: string | null, field_type: string, extra: Partial<ReuseTargetField> = {}): ReuseTargetField => ({ field_id, field_key, field_type, value: null, ...extra });

describe('reusableValues — matching by key and type (L-1)', () => {
  it('matches by field_key and the same type; the value goes to the target field id', () => {
    expect(reusableValues([src('addr', 'TEXT', '12 Main St')], [tgt('t1', 'addr', 'TEXT')])).toEqual([{ field_id: 't1', field_key: 'addr', value: '12 Main St' }]);
  });

  it('a type change in the new version, a renamed key or a field without a key is not offered', () => {
    expect(reusableValues([src('addr', 'TEXT', 'x')], [tgt('t1', 'addr', 'MULTILINE_TEXT')])).toEqual([]);
    expect(reusableValues([src('addr', 'TEXT', 'x')], [tgt('t1', 'address', 'TEXT')])).toEqual([]);
    expect(reusableValues([src(null, 'TEXT', 'x')], [tgt('t1', null, 'TEXT')])).toEqual([]);
  });

  it('a key that appears twice on the source side is ambiguous: never offered', () => {
    expect(reusableValues([src('k', 'TEXT', 'a'), src('k', 'TEXT', 'b')], [tgt('t1', 'k', 'TEXT')])).toEqual([]);
  });

  it('every allowed type is offered (the catalog keys)', () => {
    const values: Record<string, string> = {
      TEXT: 'a',
      MULTILINE_TEXT: 'a\nb',
      NUMBER: '12.5',
      DATE: '2026-11-12',
      DROPDOWN: 'b',
      RADIO: 'true',
      CHECKBOX: 'true',
      EMAIL: 'sam@example.com',
      COMPANY: 'Northwind',
      TITLE: 'Director',
      FIRST_NAME: 'Sam',
      LAST_NAME: 'Lee',
    };
    const options = { choices: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] };
    const source = REUSABLE_FIELD_TYPES.map((t) => src(t.toLowerCase(), t, values[t] ?? null));
    const target = REUSABLE_FIELD_TYPES.map((t) => tgt(`t-${t}`, t.toLowerCase(), t, t === 'DROPDOWN' ? { options } : {}));
    expect(reusableValues(source, target).map((v) => v.field_id).sort()).toEqual(REUSABLE_FIELD_TYPES.map((t) => `t-${t}`).sort());
  });

  it('never: SIGNATURE, INITIALS, SIGN_DATE, SIGNER_NAME, ACKNOWLEDGEMENT, PAYMENT', () => {
    for (const t of ['SIGNATURE', 'INITIALS', 'SIGN_DATE', 'SIGNER_NAME', 'ACKNOWLEDGEMENT', 'PAYMENT']) {
      expect(reusableValues([src('k', t, t === 'ACKNOWLEDGEMENT' ? 'true' : 'data:image/png;base64,AAA')], [tgt('t1', 'k', t)])).toEqual([]);
    }
  });

  it('never a sender-filled or read-only field (either side), nor a server-filled target', () => {
    expect(reusableValues([src('k', 'TEXT', 'x', { sender_filled: true })], [tgt('t1', 'k', 'TEXT')])).toEqual([]);
    expect(reusableValues([src('k', 'TEXT', 'x', { read_only: true })], [tgt('t1', 'k', 'TEXT')])).toEqual([]);
    expect(reusableValues([src('k', 'TEXT', 'x')], [tgt('t1', 'k', 'TEXT', { sender_filled: true })])).toEqual([]);
    expect(reusableValues([src('k', 'TEXT', 'x')], [tgt('t1', 'k', 'TEXT', { read_only: true })])).toEqual([]);
    expect(reusableValues([src('k', 'TEXT', 'x')], [tgt('t1', 'k', 'TEXT', { server_filled: true })])).toEqual([]);
  });

  it('a target that already holds a value is left alone', () => {
    expect(reusableValues([src('k', 'TEXT', 'old')], [tgt('t1', 'k', 'TEXT', { value: 'typed now' })])).toEqual([]);
  });

  it('empty values and unchecked boxes / radio options are not offered', () => {
    expect(reusableValues([src('k', 'TEXT', '   ')], [tgt('t1', 'k', 'TEXT')])).toEqual([]);
    expect(reusableValues([src('k', 'TEXT', null)], [tgt('t1', 'k', 'TEXT')])).toEqual([]);
    expect(reusableValues([src('k', 'CHECKBOX', 'false')], [tgt('t1', 'k', 'CHECKBOX')])).toEqual([]);
    expect(reusableValues([src('k', 'RADIO', 'false')], [tgt('t1', 'k', 'RADIO')])).toEqual([]);
  });
});

describe('reusableValues — the target field’s current value rules', () => {
  const choices = (...v: string[]) => ({ choices: v.map((x) => ({ value: x, label: x.toUpperCase() })) });

  it('a DROPDOWN value must still be one of the target’s choices', () => {
    expect(reusableValues([src('plan', 'DROPDOWN', 'gold')], [tgt('t1', 'plan', 'DROPDOWN', { options: choices('gold', 'silver') })])).toHaveLength(1);
    expect(reusableValues([src('plan', 'DROPDOWN', 'gold')], [tgt('t1', 'plan', 'DROPDOWN', { options: choices('silver') })])).toEqual([]);
  });

  it('a validation preset added in the new version refuses an old value that fails it', () => {
    expect(reusableValues([src('zip', 'TEXT', 'abc')], [tgt('t1', 'zip', 'TEXT', { validation: 'us_zip' })])).toEqual([]);
    expect(reusableValues([src('zip', 'TEXT', '10001')], [tgt('t1', 'zip', 'TEXT', { validation: 'us_zip' })])).toHaveLength(1);
    expect(reusableValues([src('n', 'NUMBER', '500')], [tgt('t1', 'n', 'NUMBER', { validation: 'number_range', options: { min: 0, max: 100 } })])).toEqual([]);
  });

  it('the profile-text rule applies (an EMAIL field holds an email address)', () => {
    expect(reusableValues([src('e', 'EMAIL', 'not-an-email')], [tgt('t1', 'e', 'EMAIL')])).toEqual([]);
  });
});

describe('reusableValues — visibility and order', () => {
  it('a dependent is offered only when its trigger is shown with the offered values; triggers come first', () => {
    const source = [src('more', 'TEXT', 'details'), src('co', 'CHECKBOX', 'true')];
    const target = [tgt('t-more', 'more', 'TEXT', { condition: { trigger_key: 'co', when: 'checked' } }), tgt('t-co', 'co', 'CHECKBOX')];
    expect(reusableValues(source, target).map((v) => v.field_id)).toEqual(['t-co', 't-more']);
  });

  it('a dependent whose trigger stays unchecked is left out (the fill would refuse it)', () => {
    const source = [src('more', 'TEXT', 'details'), src('co', 'CHECKBOX', 'false')];
    const target = [tgt('t-more', 'more', 'TEXT', { condition: { trigger_key: 'co', when: 'checked' } }), tgt('t-co', 'co', 'CHECKBOX')];
    expect(reusableValues(source, target)).toEqual([]);
  });
});

describe('the offer on the signing screens', () => {
  const offer: ReuseOffer = {
    source_envelope_id: 'e-old',
    source_completed_at: '2026-11-12T15:00:00.000Z',
    template_name: 'Incorporation Checklist',
    values: [
      { field_id: 'a', field_key: 'a', value: '1' },
      { field_id: 'b', field_key: 'b', value: '2' },
    ],
  };

  it('the banner wording and date', () => {
    expect(reuseOfferDate('2026-11-12T15:00:00.000Z')).toBe('12 Nov 2026');
    expect(REUSE_OFFER_COPY.banner('Incorporation Checklist', offer.source_completed_at)).toBe('Fill in from your last Incorporation Checklist (12 Nov 2026)?');
    expect(REUSE_OFFER_COPY.banner(null, offer.source_completed_at)).toBe('Fill in from your last copy of this form (12 Nov 2026)?');
    expect(REUSE_OFFER_COPY.filled(1)).toContain('1 field ');
  });

  it('shown while a value is pending for an empty field and the signer has not chosen', () => {
    expect(reuseBannerShown(offer, false, () => true)).toBe(true);
    expect(reuseBannerShown(offer, true, () => true)).toBe(false);
    expect(reuseBannerShown(offer, false, () => false)).toBe(false);
    expect(reuseBannerShown(null, false, () => true)).toBe(false);
    expect(pendingReuseValues(offer, (id) => id === 'b')).toEqual([{ field_id: 'b', field_key: 'b', value: '2' }]);
  });

  it('a filled value stays marked until the signer changes it', () => {
    expect(isFromLastCopy({ a: '1' }, 'a', '1')).toBe(true);
    expect(isFromLastCopy({ a: '1' }, 'a', '1 changed')).toBe(false);
    expect(isFromLastCopy({ a: '1' }, 'b', '1')).toBe(false);
  });
});

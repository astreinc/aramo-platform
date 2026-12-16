import { describe, expect, it } from 'vitest';

import {
  formDisplayStatus,
  formEmailClash,
  formEmailHash,
  formLinkToken,
  formPublishIssue,
  formRefusal,
  formTemplateIssue,
  generateFormLinkNonce,
  hashFormLinkToken,
  isFormLinkToken,
  respondentRoleOf,
  withinDuplicateWindow,
  type FormTemplateFacts,
} from '../lib/forms/form-rules.js';

// Aramo-Sign-Forms-1-Directive-v1_0-LOCKED (b4154667) §5 — the Forms rules.

const NOW = new Date('2026-12-16T12:00:00Z');
const ROLES = [
  { role_key: 'hire', label: 'New hire', kind: 'SIGNER' as const, order: 1 },
  { role_key: 'hr', label: 'HR', kind: 'SIGNER' as const, order: 2 },
  { role_key: 'copy', label: 'Payroll', kind: 'CC' as const, order: 3 },
];
const FACTS: FormTemplateFacts = { roles: ROLES, fields_per_role: { hire: 3, hr: 1 }, sender_filled_keys: [], sender_variable_keys: ['start_date'] };
const HR = { role_key: 'hr', name: 'Anita', email: 'anita@acme.test' };

describe('FORMS-1 — which templates can become a form (R-2)', () => {
  it('the respondent is the first SIGNER role by order', () => {
    expect(respondentRoleOf(ROLES)?.role_key).toBe('hire');
    expect(respondentRoleOf([...ROLES].reverse())?.role_key).toBe('hire');
    expect(respondentRoleOf(null)).toBeNull();
  });

  it('refuses each ineligible template with its reason', () => {
    expect(formTemplateIssue({ ...FACTS, roles: null })).toBe('template_has_no_roles');
    expect(formTemplateIssue({ ...FACTS, roles: [] })).toBe('template_has_no_roles');
    expect(formTemplateIssue({ ...FACTS, roles: [ROLES[2] as (typeof ROLES)[number]] })).toBe('no_signer_role');
    expect(formTemplateIssue({ ...FACTS, fields_per_role: { hr: 1 } })).toBe('respondent_role_has_no_field');
    expect(formTemplateIssue({ ...FACTS, fields_per_role: { hire: 1 } })).toBe('signer_role_has_no_field');
    // FORMS-1-DV-2 — a field the sender fills is not supported on a form in v1.
    expect(formTemplateIssue({ ...FACTS, sender_filled_keys: ['salary'] })).toBe('sender_filled_fields');
    expect(formTemplateIssue(FACTS)).toBeNull();
  });

  it('every other signing role is preset, presets fit the roles, and every sender value is given', () => {
    const ok = { presets: [HR], cc: [], values: { start_date: '2027-01-04' } };
    expect(formPublishIssue(FACTS, ok)).toBeNull();
    expect(formPublishIssue(FACTS, { ...ok, presets: [] })).toEqual({ reason: 'preset_missing', detail: 'hr' });
    expect(formPublishIssue(FACTS, { ...ok, presets: [HR, { ...HR, role_key: 'hire' }] })).toEqual({ reason: 'preset_for_respondent', detail: 'hire' });
    expect(formPublishIssue(FACTS, { ...ok, presets: [HR, { ...HR, role_key: 'nope' }] })).toEqual({ reason: 'preset_unknown_role', detail: 'nope' });
    expect(formPublishIssue(FACTS, { ...ok, cc: [{ ...HR, role_key: 'hr' }] })).toEqual({ reason: 'preset_unknown_role', detail: 'hr' });
    expect(formPublishIssue(FACTS, { ...ok, cc: [{ role_key: 'copy', name: 'Pay', email: 'pay@acme.test' }] })).toBeNull();
    expect(formPublishIssue(FACTS, { ...ok, values: { start_date: '  ' } })).toEqual({ reason: 'value_missing', detail: 'start_date' });
  });

  it("the respondent's email may not be a preset person's", () => {
    expect(formEmailClash(' ANITA@acme.test ', [HR], [])).toBe(true);
    expect(formEmailClash('ravi@mail.test', [HR], [])).toBe(false);
  });
});

describe('FORMS-1 — whether a form accepts a response (R-3, R-7)', () => {
  const open = { status: 'ACTIVE' as const, max_responses: 2, responses_used: 0, valid_until: null };

  it('closed reads as not found; paused, expired and full are refused; else open', () => {
    expect(formRefusal(open, NOW)).toBeNull();
    expect(formRefusal({ ...open, status: 'CLOSED' }, NOW)).toBe('not_found');
    expect(formRefusal({ ...open, status: 'PAUSED' }, NOW)).toBe('paused');
    expect(formRefusal({ ...open, valid_until: NOW }, NOW)).toBe('expired');
    expect(formRefusal({ ...open, valid_until: new Date(NOW.getTime() + 1000) }, NOW)).toBeNull();
    expect(formRefusal({ ...open, responses_used: 2 }, NOW)).toBe('limit_reached');
  });

  it('the list status follows the same rule', () => {
    expect(formDisplayStatus(open, NOW)).toBe('ACTIVE');
    expect(formDisplayStatus({ ...open, status: 'CLOSED' }, NOW)).toBe('CLOSED');
    expect(formDisplayStatus({ ...open, responses_used: 5 }, NOW)).toBe('LIMIT_REACHED');
    expect(formDisplayStatus({ ...open, valid_until: new Date(0) }, NOW)).toBe('EXPIRED');
  });

  it('the duplicate window (0 = off)', () => {
    const day = 24 * 60 * 60 * 1000;
    expect(withinDuplicateWindow(null, 7, NOW)).toBe(false);
    expect(withinDuplicateWindow(new Date(NOW.getTime() - 6 * day), 7, NOW)).toBe(true);
    expect(withinDuplicateWindow(new Date(NOW.getTime() - 7 * day), 7, NOW)).toBe(false);
    expect(withinDuplicateWindow(new Date(NOW.getTime() - 1000), 0, NOW)).toBe(false);
  });
});

describe('FORMS-1 — the public link (FORMS-1-DV-3) and the email hash', () => {
  it('the link token is derived (same inputs, same token), looks like a link token, and a new nonce changes it', () => {
    const nonce = generateFormLinkNonce();
    const a = formLinkToken('secret', 'form-1', nonce);
    expect(isFormLinkToken(a)).toBe(true);
    expect(formLinkToken('secret', 'form-1', nonce)).toBe(a);
    expect(formLinkToken('secret', 'form-1', generateFormLinkNonce())).not.toBe(a);
    expect(formLinkToken('other', 'form-1', nonce)).not.toBe(a);
    expect(hashFormLinkToken(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(isFormLinkToken('short')).toBe(false);
    expect(isFormLinkToken(`${a}/x`)).toBe(false);
  });

  it('the email hash ignores case and spaces and is bound to the form', () => {
    expect(formEmailHash('f1', ' Ravi@Mail.test ')).toBe(formEmailHash('f1', 'ravi@mail.test'));
    expect(formEmailHash('f2', 'ravi@mail.test')).not.toBe(formEmailHash('f1', 'ravi@mail.test'));
    expect(formEmailHash('f1', 'ravi@mail.test')).toMatch(/^[0-9a-f]{64}$/);
  });
});

// PERSONAL-NO-SMS-1 (LOCKED) NS-2 — the young-account limit refusals read the same on web and app.
import { YOUNG_ACCOUNT_LIMIT_COPY, refusalMessage } from '../index.js';

describe('PERSONAL-NO-SMS-1 young_account_limit', () => {
  it('daily and signers limits have their own words', () => {
    expect(refusalMessage({ code: 'INVALID_REQUEST', status: 429, details: { reason: 'young_account_limit', limit: 'daily' } })).toBe(YOUNG_ACCOUNT_LIMIT_COPY.daily);
    expect(refusalMessage({ code: 'VALIDATION_ERROR', status: 422, details: { reason: 'young_account_limit', limit: 'signers' } })).toBe(YOUNG_ACCOUNT_LIMIT_COPY.signers);
  });
});

// FINISH-LATER-1 (LOCKED) FL-6 — the one set of words for web and the app.
import { FINISH_LATER_COPY } from '../index.js';

describe('FINISH_LATER_COPY', () => {
  it('has the directive wording', () => {
    expect(FINISH_LATER_COPY.action).toBe('Finish later');
    expect(FINISH_LATER_COPY.saved_title).toBe('Your progress is saved');
    expect(FINISH_LATER_COPY.saved_body).toMatch(/^Nothing has been signed or sent yet\./);
    expect(FINISH_LATER_COPY.app_saved_inbox).toMatch(/still in Needs me/);
    expect(FINISH_LATER_COPY.app_saved_link).toMatch(/link in your email/);
  });
});

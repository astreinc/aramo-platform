import { DELETED_GROUPS_COPY, ENVELOPE_DELETE_COPY } from '../index.js';

// WEB-DELETED-1 WD-3 — the Deleted page's two groups have ONE wording on web and in the app.
describe('DELETED_GROUPS_COPY', () => {
  it('names the two groups and keeps the app wording unchanged', () => {
    expect(DELETED_GROUPS_COPY.sent_heading).toBe('Sent by me');
    expect(DELETED_GROUPS_COPY.received_heading).toBe('Received');
    expect(DELETED_GROUPS_COPY.received_help).toBe('Envelopes you deleted from your inbox. Restore brings one back. The sender’s envelope isn’t affected.');
    expect(DELETED_GROUPS_COPY.empty).toBe('Nothing deleted.');
    expect(DELETED_GROUPS_COPY.restored).toBe('Restored to your inbox');
    expect(DELETED_GROUPS_COPY.link).toBe('Deleted');
  });

  it('the Sent by me help stays the envelope delete copy', () => {
    expect(ENVELOPE_DELETE_COPY.deleted_help).toMatch(/^Envelopes you deleted are hidden only for your organization\./);
  });
});

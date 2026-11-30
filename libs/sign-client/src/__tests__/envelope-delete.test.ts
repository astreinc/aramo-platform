// Runs under vitest and mobile Jest (globals only).
import { ENVELOPE_DELETE_COPY, deleteBlockMessage, deleteBlockReason, envelopeDeleteRoute, envelopeRestoreRoute } from '../index.js';

// APP-DELETED-1 — one copy for web and the app.
describe('envelope delete / restore', () => {
  it('keeps the web wording', () => {
    expect(ENVELOPE_DELETE_COPY.delete_title).toBe('Delete this envelope?');
    expect(ENVELOPE_DELETE_COPY.deleted).toBe('Moved to Deleted');
    expect(ENVELOPE_DELETE_COPY.restored).toBe('Envelope restored');
    expect(ENVELOPE_DELETE_COPY.delete_when_finished).toBe('Finish or void this envelope before deleting it.');
  });

  it('names the sender routes, encoding the id', () => {
    expect(envelopeDeleteRoute('e-1')).toBe('/v1/sign/sender/envelopes/e-1/delete');
    expect(envelopeRestoreRoute('a/b')).toBe('/v1/sign/sender/envelopes/a%2Fb/restore');
  });
});

// WEB-DELETED-1 A2 (UAT DEL-05 / DEL-09) — why Delete is not offered; the server's actions decide.
describe('deleteBlockReason', () => {
  const no = { delete: false, void: false };
  it('another application\'s finished envelope: managed_by_app (expired included)', () => {
    for (const status of ['COMPLETED', 'DECLINED', 'VOIDED', 'EXPIRED']) {
      expect(deleteBlockReason({ status, source_application: 'aramo-ats' }, no)).toBe('managed_by_app');
    }
    expect(deleteBlockMessage('managed_by_app', 'aramo-ats')).toBe('Sent from Aramo ATS. Delete it in Aramo ATS.');
    expect(deleteBlockMessage('managed_by_app', 'some-integration')).toBe('This envelope is managed by the application that sent it. Delete it there.');
  });

  it('an open, voidable envelope: finish_first (DEL-09 wording)', () => {
    expect(deleteBlockReason({ status: 'SENT', source_application: 'aramo-sign' }, { delete: false, void: true })).toBe('finish_first');
    expect(deleteBlockMessage('finish_first')).toBe(ENVELOPE_DELETE_COPY.delete_when_finished);
  });

  it('nothing to say when Delete is offered, for Sign\'s own finished envelope without it, or a draft', () => {
    expect(deleteBlockReason({ status: 'EXPIRED', source_application: 'aramo-ats' }, { delete: true, void: false })).toBeNull();
    expect(deleteBlockReason({ status: 'COMPLETED', source_application: 'aramo-sign' }, no)).toBeNull();
    expect(deleteBlockReason({ status: 'COMPLETED' }, no)).toBeNull();
    expect(deleteBlockReason({ status: 'DRAFT', source_application: 'aramo-ats' }, no)).toBeNull();
  });
});

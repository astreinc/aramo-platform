import { EVENT_LABELS, eventLabel } from '../index.js';

describe('activity wording (UAT Ap-493)', () => {
  it('uses the agreed words', () => {
    expect(eventLabel('ENVELOPE_CREATED')).toBe('Created');
    expect(eventLabel('ENVELOPE_SENT')).toBe('Sent');
    expect(eventLabel('SESSION_EXCHANGED')).toBe('Opened');
    expect(eventLabel('DISCLOSURE_ACCEPTED')).toBe('Agreed to sign electronically');
    expect(eventLabel('ENVELOPE_COMPLETED')).toBe('Completed · certificate issued');
    expect(eventLabel('ENVELOPE_EXPIRED')).toBe('Expired');
  });

  it('adds the reason in quotes, or the document title', () => {
    expect(eventLabel('ENVELOPE_VOIDED', { reason: 'void' })).toBe('Voided · “void”');
    expect(eventLabel('DOCUMENT_ATTACHED', { title: 'Lease' })).toBe('Document attached · Lease');
    expect(eventLabel('ENVELOPE_VOIDED', null)).toBe('Voided');
  });

  it('purge lines never carry a reason', () => {
    expect(eventLabel('ENVELOPE_PURGE_QUEUED', { reason: 'x' })).toBe('Purge scheduled');
  });

  it('an unknown event reads as plain words', () => {
    expect(eventLabel('SOME_NEW_EVENT')).toBe('Some new event');
  });

  it('every known event has words', () => {
    for (const words of Object.values(EVENT_LABELS)) expect(words.length).toBeGreaterThan(0);
  });
});

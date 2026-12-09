// Runs under vitest and mobile Jest (globals only).
import { SIGN_SUBJECT_PREFIX, signatureRequestSubject, subjectDocumentTitle, UNTITLED_ENVELOPE, defaultEnvelopeSubject, followDocumentsSubject, isAutoSubject, subjectAtSend } from '../index.js';

// Field test 2026-11-24 — the email added "Please sign: " to a subject that already had it.
describe('envelope email subject', () => {
  it('the request email uses the subject as written when it already says "Please sign:"', () => {
    expect(signatureRequestSubject('Please sign: Normal pdf')).toBe('Please sign: Normal pdf');
    expect(signatureRequestSubject('please sign:Normal pdf')).toBe('please sign:Normal pdf');
  });
  it('adds the prefix to a bare title (an older envelope, a template, the API)', () => {
    expect(signatureRequestSubject('Normal pdf')).toBe(`${SIGN_SUBJECT_PREFIX}Normal pdf`);
  });
  it('a sender’s own wording is kept as written in the request subject', () => {
    expect(signatureRequestSubject('Offer letter for Jo — please review')).toBe('Please sign: Offer letter for Jo — please review');
  });
  it('the document title drops the prefix; a subject that is only the prefix stays as is', () => {
    expect(subjectDocumentTitle('Please sign: Normal pdf')).toBe('Normal pdf');
    expect(subjectDocumentTitle('  PLEASE  SIGN :  Lease ')).toBe('Lease');
    expect(subjectDocumentTitle('Lease')).toBe('Lease');
    expect(subjectDocumentTitle('Please sign:')).toBe('Please sign:');
  });
});

// WEB-SUBJECT-1 WS-1 — the subject follows the first document until the sender edits it (web ≡ app).
describe('subject follows the first document', () => {
  it('the default: "Please sign: {first}" (self-sign keeps the name)', () => {
    expect(defaultEnvelopeSubject('Lease')).toBe('Please sign: Lease');
    expect(defaultEnvelopeSubject('Lease', true)).toBe('Lease');
    expect(defaultEnvelopeSubject(undefined)).toBe('');
  });

  it('an automatic subject: the placeholder, a known title, bare or prefixed', () => {
    expect(isAutoSubject(UNTITLED_ENVELOPE, [])).toBe(true);
    expect(isAutoSubject('Normal pdf', ['Normal pdf'])).toBe(true);
    expect(isAutoSubject('Please sign: Normal pdf', ['Normal pdf'])).toBe(true);
    expect(isAutoSubject('Q4 lease for Acme', ['Normal pdf'])).toBe(false);
  });

  it('UAT — replacing the only document: delete → placeholder, upload → the new name', () => {
    expect(followDocumentsSubject('Normal pdf', ['Normal pdf'], undefined)).toBe(UNTITLED_ENVELOPE);
    expect(followDocumentsSubject(UNTITLED_ENVELOPE, [], 'text tags')).toBe('text tags');
    // In one step (a reorder or a replace that keeps a document), straight to the new first.
    expect(followDocumentsSubject('Please sign: Normal pdf', ['Normal pdf', 'text tags'], 'text tags')).toBe('text tags');
  });

  it('a subject the sender wrote is kept; an unchanged first document changes nothing', () => {
    expect(followDocumentsSubject('Q4 lease for Acme', ['Normal pdf'], 'text tags')).toBeNull();
    expect(followDocumentsSubject('Normal pdf', ['Normal pdf'], 'Normal pdf')).toBeNull();
  });
});

describe('UAT Ap-495 — subjectAtSend', () => {
  it('an empty subject on a placeholder envelope takes the first document name (web = app)', () => {
    expect(subjectAtSend('', 'Untitled envelope', 'Lease.pdf')).toBe('Lease.pdf');
    expect(subjectAtSend(undefined, 'Untitled envelope', 'Lease.pdf')).toBe('Lease.pdf');
    expect(subjectAtSend('   ', 'Untitled envelope', 'Lease.pdf')).toBe('Lease.pdf');
  });
  it('the sender’s own subject wins; the same subject changes nothing', () => {
    expect(subjectAtSend(' Offer letter ', 'Untitled envelope', 'Lease.pdf')).toBe('Offer letter');
    expect(subjectAtSend('Offer letter', 'Offer letter', 'Lease.pdf')).toBeNull();
  });
  it('an empty subject keeps a stored one that is not the placeholder', () => {
    expect(subjectAtSend('', 'Lease.pdf', 'Lease.pdf')).toBeNull();
    expect(subjectAtSend('', 'My contract', 'Lease.pdf')).toBeNull();
  });
  it('no document: the placeholder stays', () => {
    expect(subjectAtSend('', 'Untitled envelope', undefined)).toBeNull();
  });
});

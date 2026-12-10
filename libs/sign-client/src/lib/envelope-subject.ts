// An envelope's email subject — ONE rule for Sign web, the Aramo Sign app and the signing
// emails (sign-service). PO 2026-11-18 (DocuSign comparison): the editors start the subject as
// "Please sign: {first document}", and the sender may edit it. The signature-request email uses
// the subject AS WRITTEN (adding "Please sign: " only when it is not there yet: an older
// envelope, a template or the API may give a bare title), and every other line names the
// document WITHOUT the prefix ("You've been asked to review and sign "Lease"", "Completed: Lease").
// Field test 2026-11-24: the email added its own prefix to the editors' and sent
// "Please sign: Please sign: Lease".
//
// Pure TypeScript ESM, no dependency (type:client-shared).

import { ENVELOPE_SUBJECT_MAX } from './validation.js';

/** The prefix the editors start a subject with. */
export const SIGN_SUBJECT_PREFIX = 'Please sign: ';

const PREFIX = /^\s*please\s+sign\s*:\s*/i;

/** The subject without a leading "Please sign:" (any case or spacing); the subject itself if that leaves nothing. */
export function subjectDocumentTitle(subject: string): string {
  const title = subject.replace(PREFIX, '').trim();
  return title.length > 0 ? title : subject.trim();
}

/** The signature-request email's subject: the sender's subject, with "Please sign: " added only when missing. */
export function signatureRequestSubject(subject: string): string {
  return PREFIX.test(subject) ? subject.trim() : `${SIGN_SUBJECT_PREFIX}${subject.trim()}`;
}

// WEB-SUBJECT-1 (LOCKED) WS-1 — the subject follows the envelope's first document until the
// sender edits it, on web and in the app (the app keeps an explicit "edited" flag; the web
// recognises an untouched subject by its value).

/** The server's placeholder subject for an envelope without one yet. */
export const UNTITLED_ENVELOPE = 'Untitled envelope';

/** The subject the editors start with: "Please sign: {first document}" (a self-signed document keeps its name). */
export function defaultEnvelopeSubject(firstTitle: string | null | undefined, selfSign = false): string {
  const doc = (firstTitle ?? '').trim();
  if (doc === '') return '';
  return (selfSign ? doc : `${SIGN_SUBJECT_PREFIX}${doc}`).slice(0, ENVELOPE_SUBJECT_MAX);
}

/** True while the subject is still an automatic one: the placeholder, or a known document title with or without the prefix. */
export function isAutoSubject(subject: string, titles: readonly string[]): boolean {
  const s = subject.trim();
  if (s === '' || s === UNTITLED_ENVELOPE) return true;
  const bare = PREFIX.test(s) ? s.replace(PREFIX, '').trim() : s;
  return titles.some((t) => t.trim() !== '' && (t.trim() === s || t.trim() === bare || defaultEnvelopeSubject(t) === s));
}

/**
 * After the documents change: the subject to store, or null to keep the current one. An automatic
 * subject follows the new first document (stored bare, as the web stores it; the editors add the
 * prefix); with no document left it returns to the placeholder. A subject the sender wrote is kept.
 */
export function followDocumentsSubject(subject: string, previousTitles: readonly string[], nextFirstTitle: string | null | undefined): string | null {
  const next = (nextFirstTitle ?? '').trim();
  if (!isAutoSubject(subject, next === '' ? previousTitles : [...previousTitles, next])) return null;
  const target = next === '' ? UNTITLED_ENVELOPE : next.slice(0, ENVELOPE_SUBJECT_MAX);
  return target === subject.trim() ? null : target;
}

/**
 * UAT Ap-495 (2026-12-08) — the subject an envelope is SENT with, or null to keep the stored one.
 * The sender's own subject wins. With none given (the box left empty), an envelope still carrying
 * the placeholder takes its first document's name, as the app's does: the web sent "Untitled
 * envelope" because it kept the placeholder while the app stored the document's name.
 */
export function subjectAtSend(given: string | null | undefined, stored: string, firstTitle: string | null | undefined): string | null {
  const wrote = (given ?? '').trim();
  if (wrote !== '') return wrote === stored ? null : wrote.slice(0, ENVELOPE_SUBJECT_MAX);
  const doc = (firstTitle ?? '').trim();
  return stored.trim() === UNTITLED_ENVELOPE && doc !== '' ? doc.slice(0, ENVELOPE_SUBJECT_MAX) : null;
}

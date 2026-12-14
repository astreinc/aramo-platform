// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-1 — the SYSTEM document types
// the ATS writes by itself, with the key and name it stores on each document (no FK into `documents`,
// and the ATS never reads `documents` tables). Ids, keys and names are the seeded documents.DocumentType
// rows (libs/documents migrations 20260923170000 / 20260924120000).
export const RIGHT_TO_REPRESENT_DOCUMENT_TYPE = {
  id: 'd0c50005-0000-7000-8000-000000000001',
  key: 'RIGHT_TO_REPRESENT',
  name: 'Right to Represent',
} as const;

export const OFFER_LETTER_DOCUMENT_TYPE = {
  id: 'd0c50006-0000-7000-8000-000000000001',
  key: 'OFFER_LETTER',
  name: 'Offer Letter',
} as const;

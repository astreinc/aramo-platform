import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNull, PDFNumber, PDFRef, PDFString, type PDFContext, type PDFObject } from 'pdf-lib';

// PDF-ATTACH-1 Amendment A2 (Aramo-PDF-Attachment-Strip-1-Amendment-A2-Navigation-Open-Action-v1_0-LOCKED)
// ATT-13 — a catalog /OpenAction that only navigates (open at a page, or a named destination) is
// removed at upload instead of refused. Losing it changes nothing a signer sees: the viewer
// opens at page 1, the default. Every other open action (JavaScript, Launch, URI, Named,
// GoToR, GoToE, SubmitForm, ImportData, Rendition, Sound, Movie, RichMediaExecute, or a GoTo
// chained with /Next) is left in place for the safe-upload gates to refuse, as before A2.
// One rule for both paths: the upload pre-gate step (SafePdfPipeline.acceptRemovingAttachments)
// and the fillable-form import (importPdfForm) use isNavigationOpenAction.

const N = (s: string): PDFName => PDFName.of(s);

/** The explicit destination types of ISO 32000-1 §12.3.2.2 (Table 151). */
const FIT_TYPES = new Set(['/XYZ', '/Fit', '/FitH', '/FitV', '/FitR', '/FitB', '/FitBH', '/FitBV']);

function resolve(ctx: PDFContext, o: PDFObject | undefined): PDFObject | undefined {
  return o instanceof PDFRef ? ctx.lookup(o) : o;
}

/** `[page /Fit…  n …]`: a page (reference or number), a fit type, then numbers or null only. */
function isExplicitDestination(ctx: PDFContext, o: PDFObject | undefined): boolean {
  const a = resolve(ctx, o);
  if (!(a instanceof PDFArray) || a.size() < 2) return false;
  const page = a.get(0);
  if (!(page instanceof PDFRef) && !(page instanceof PDFNumber)) return false;
  const fit = a.get(1);
  if (!(fit instanceof PDFName) || !FIT_TYPES.has(fit.asString())) return false;
  for (let i = 2; i < a.size(); i += 1) {
    const v = resolve(ctx, a.get(i));
    if (!(v instanceof PDFNumber) && v !== PDFNull) return false;
  }
  return true;
}

/** A named destination: a name or a (literal or hex) string. */
function isNamedDestination(ctx: PDFContext, o: PDFObject | undefined): boolean {
  const v = resolve(ctx, o);
  return v instanceof PDFName || v instanceof PDFString || v instanceof PDFHexString;
}

function isDestination(ctx: PDFContext, o: PDFObject | undefined): boolean {
  return isExplicitDestination(ctx, o) || isNamedDestination(ctx, o);
}

/**
 * ATT-13 — true when an /OpenAction value only navigates: a destination (array, name or string),
 * or an action dictionary with /S /GoTo, a /D destination and no /Next.
 */
export function isNavigationOpenAction(ctx: PDFContext, o: PDFObject | undefined): boolean {
  const v = resolve(ctx, o);
  if (v === undefined) return false;
  if (!(v instanceof PDFDict)) return isDestination(ctx, v);
  const s = v.get(N('S'));
  if (!(s instanceof PDFName) || s.asString() !== '/GoTo') return false;
  if (v.get(N('Next')) !== undefined) return false;
  return isDestination(ctx, v.get(N('D')));
}

export interface NavigationOpenActionRemoval {
  bytes: Uint8Array;
  changed: boolean;
}

/**
 * ATT-13 — removes a navigation-only catalog /OpenAction. A file without one, with any other
 * open action, or that cannot be parsed is returned byte-for-byte (ATT-3; the gate decides).
 */
export async function removeNavigationOpenAction(bytes: Uint8Array): Promise<NavigationOpenActionRemoval> {
  const unchanged = { bytes, changed: false };
  let doc: PDFDocument;
  let action: PDFObject | undefined;
  try {
    doc = await PDFDocument.load(bytes, { updateMetadata: false });
    action = doc.catalog.get(N('OpenAction'));
  } catch {
    return unchanged;
  }
  const ctx = doc.context;
  if (!isNavigationOpenAction(ctx, action)) return unchanged;
  doc.catalog.delete(N('OpenAction'));
  // An indirect action (or destination) object is not written out either.
  if (action instanceof PDFRef) ctx.delete(action);
  return { bytes: await doc.save({ useObjectStreams: false }), changed: true };
}

// LIST-STATUS-1 (Aramo-Sign-List-Status-1-Directive-v1_0-LOCKED) — the ONE answer to "what does
// this agreement show" for Sign web and the Aramo Sign app (PO 2026-11-21 "one rule, one place,
// all UIs"). Screens render the result; they add no branch and no copy of their own.
//
//   L-1  agreementRowDisplay — a list row: label (always the envelope status, Correcting
//        included, so it matches the Status filter) + detail (what it means for the user; never
//        restates the label) + needsYou / icon / tone.
//   L-6a envelopeStatusDisplay — the envelope page: the same label rule, plus the SIGN-CORRECT-1
//        A2 notice of who is correcting and until when.
//   A-4  inboxItemLine — the web Inbox page's status column.
//
// Pure TypeScript ESM, no dependency (type:client-shared).
import { STATUS_LABEL, type AgreementQueryFacts, type AgreementStatus } from './agreements-query.js';
import {
  awaitingYou,
  isUpcomingItem,
  needsMe,
  receivedStatusText,
  selfSignNow,
  statusIcon,
  tileTone,
  type AgreementReceivedInput,
  type AgreementRow,
  type StatusIcon,
} from './agreements.js';

const OPEN: ReadonlySet<string> = new Set(['SENT', 'IN_PROGRESS']);

/** What one Agreements row shows (web and app render exactly this). */
export interface AgreementRowDisplay {
  /** DRAFT … EXPIRED, CORRECTING included. A value the server adds later passes through as-is. */
  readonly status: AgreementStatus | string;
  /** STATUS_LABEL[status]: always the envelope status. */
  readonly label: string;
  /** What it means for the user; never equal to the label and never starting with it. */
  readonly detail: string | null;
  /** The row waits on the user (accent styling). The Sign action still comes from the server's `actions`. */
  readonly needsYou: boolean;
  readonly icon: StatusIcon;
  readonly tone: 'needs' | 'completed' | 'declined' | 'other';
}

/** The status a label shows: a live correction pause on an open envelope reads Correcting. */
function displayStatus(status: string, correcting: boolean | null | undefined): string {
  return OPEN.has(status) && correcting === true ? 'CORRECTING' : status;
}

/** The label for a status, the raw value for one the lib does not know yet. */
export function statusLabel(status: string): string {
  return (STATUS_LABEL as Readonly<Record<string, string>>)[status] ?? status;
}

const fromPart = (from: string | null | undefined): string => (from ? ` · from ${from}` : '');

function receivedDetail(i: AgreementReceivedInput): string | null {
  if (i.can_sign) return `Needs your signature${fromPart(i.from)}`;
  if (isUpcomingItem(i)) return `Not your turn yet${fromPart(i.from)}`;
  // receivedStatusText words are the user's own part only (§4.6): "You signed · …", "You declined".
  const own = receivedStatusText(i);
  if (own !== null && own.startsWith('You ')) return own;
  return i.from ? `From ${i.from}` : null;
}

function sentDetail(row: Extract<AgreementRow, { kind: 'sent' }>): string | null {
  const e = row.item;
  // Copy recipients (M-A5 RECEIVES_COPY) never sign: they are not counted or named here.
  const signers = e.recipients.filter((r) => r.recipient_kind !== 'RECEIVES_COPY');
  const signed = signers.filter((s) => s.status === 'SIGNED').length;
  switch (e.status) {
    case 'DRAFT':
      return 'Not sent';
    case 'COMPLETED': {
      // The list carries no per-signer signed_at, so a name is only certain with one signer.
      const only = signers.length === 1 ? signers[0] : undefined;
      if (only) return `Signed by ${only.name}`;
      return signers.length > 0 ? `All ${signers.length} signed` : null;
    }
    case 'DECLINED': {
      const by = signers.find((s) => s.status === 'DECLINED');
      return by ? `${by.name} declined` : 'A signer declined';
    }
    case 'VOIDED':
    case 'EXPIRED':
      return null;
    default:
      if (!OPEN.has(e.status)) return null;
      // W2 (A3.5) — only the user's own signature remains.
      return `${e.awaiting_you === true ? 'Waiting for you' : 'Waiting for others'} · ${signed} of ${signers.length} signed`;
  }
}

/** LIST-STATUS-1 L-1 — the whole row, for every kind of row. */
export function agreementRowDisplay(row: AgreementRow): AgreementRowDisplay {
  const correcting = row.kind === 'local-draft' ? null : (row.item as AgreementQueryFacts).correcting;
  const status = displayStatus(row.status, correcting);
  const detail = row.kind === 'local-draft' ? 'Not sent · saved on this phone' : row.kind === 'received' ? receivedDetail(row.item) : sentDetail(row);
  return {
    status,
    label: statusLabel(status),
    detail,
    needsYou: needsMe(row) || awaitingYou(row) || selfSignNow(row),
    icon: statusIcon(row),
    tone: tileTone(row),
  };
}

/** A live SIGN-CORRECT-1 A2 pause as the envelope detail carries it (null when none is live). */
export interface EnvelopeCorrectionInput {
  readonly paused_by_name?: string | null;
  readonly until: string;
}

/** What the envelope page shows above its body (web and app). */
export interface EnvelopeStatusDisplay {
  readonly status: AgreementStatus | string;
  readonly label: string;
  /** "Correcting · by Deepika · signing paused until 1:29 AM", or null when no pause is live. */
  readonly correctionNotice: string | null;
}

/**
 * LIST-STATUS-1 L-6a — the envelope page's status. The server decides whether a pause is live
 * (`correction` is null otherwise); `formatTime` is the client's own locale time display.
 */
export function envelopeStatusDisplay(
  env: { readonly status: string; readonly correction?: EnvelopeCorrectionInput | null },
  formatTime: (iso: string) => string,
): EnvelopeStatusDisplay {
  const live = env.correction != null && OPEN.has(env.status);
  const status = displayStatus(env.status, live);
  return {
    status,
    label: statusLabel(status),
    correctionNotice: live && env.correction ? `Correcting · by ${env.correction.paused_by_name ?? 'a sender'} · signing paused until ${formatTime(env.correction.until)}` : null,
  };
}

/**
 * LIST-STATUS-1 A-4 — the web Inbox page's status column for one received item. `actions` are
 * the server's item actions; `formatDate` is the client's own date display.
 */
export function inboxItemLine(
  i: AgreementReceivedInput & { readonly expires_at?: string | null },
  actions: { readonly sign: boolean; readonly download: boolean },
  formatDate: (iso: string | null | undefined) => string,
): string {
  if (actions.sign) return `Sign by ${formatDate(i.expires_at)}`;
  if (isUpcomingItem(i)) return 'Not your turn yet';
  if (actions.download) return `Completed ${formatDate(i.completed_at)}`;
  return receivedStatusText(i) ?? 'In progress';
}

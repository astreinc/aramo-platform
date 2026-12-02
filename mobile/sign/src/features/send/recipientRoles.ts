// Recipient kinds in the Send flow (M-A5 §1, §2, §3.5, §4.1; M-A4 §6.1). Plain rules
// that mirror what PUT …/recipients refuses, so the sender learns it before a save
// fails — the server still decides, and its reason is shown when it refuses:
//   - signing recipients (SIGNER, IN_PERSON_SIGNER): at most 10 (too_many_signers);
//   - RECEIVES_COPY: at most 10 (too_many_copy_recipients), with a copy timing
//     (copy_delivery_required), and never any fields (copy_recipient_has_fields);
//   - emails are distinct across all kinds; a missing email is never a duplicate;
//   - email is optional for IN_PERSON_SIGNER only;
//   - Assign to me applies to SIGNER only (assign_to_me_not_signer);
//   - a WITNESS attests for one SIGNER or IN_PERSON_SIGNER, named by its position in the
//     wire list (witness_for_index); one witness per signer (witness_duplicate);
//   - the access code and the identity check apply to SIGNER and WITNESS only; text
//     delivery and the SMS code apply to SIGNER only (their own route).
// Copy recipients never take part in the signing order: the wire list is the signing
// recipients in their order, then the copy recipients.
import {
  ACCESS_CODE_MAX_LENGTH,
  ACCESS_CODE_MIN_LENGTH,
  PHONE_HINT as SHARED_PHONE_HINT,
  RECIPIENT_COPY,
  ROLE_LABELS,
  isE164,
  isValidAccessCode,
  isValidEmail,
  isWitnessable as sharedWitnessable,
  witnessTargets as sharedWitnessTargets,
} from '@aramo/sign-client';

import {
  MAX_COPY_RECIPIENTS,
  MAX_RECIPIENTS,
  NO_MESSAGING,
  hasMessaging,
  type CopyDelivery,
  type DraftRecipient,
  type IdentityCheck,
  type RecipientKind,
} from './draftModel';

// Client Rule Consolidation C3 (audit row 30, Appendix A) — the one set of role labels.
export const ROLE_CHIPS: readonly { readonly kind: RecipientKind; readonly label: string }[] = [
  { kind: 'SIGNER', label: ROLE_LABELS.SIGNER },
  { kind: 'IN_PERSON_SIGNER', label: ROLE_LABELS.IN_PERSON_SIGNER },
  { kind: 'RECEIVES_COPY', label: ROLE_LABELS.RECEIVES_COPY },
  { kind: 'WITNESS', label: ROLE_LABELS.WITNESS },
];

export const COPY_TIMING: readonly { readonly key: CopyDelivery; readonly label: string }[] = [
  { key: 'ON_SEND', label: 'When sent' },
  { key: 'ON_COMPLETION', label: 'After completion' },
  { key: 'BOTH', label: 'Both' },
];

/** A new copy recipient receives the completed document (handoff §4.6 footnote). */
export const DEFAULT_COPY_DELIVERY: CopyDelivery = 'ON_COMPLETION';

export function copyTimingLabel(d: CopyDelivery | null | undefined): string {
  return COPY_TIMING.find((x) => x.key === d)?.label ?? 'Not chosen';
}

type Kinded = Pick<DraftRecipient, 'kind'>;

export function kindOf(r: Kinded): RecipientKind {
  return r.kind ?? 'SIGNER';
}
export function isCopy(r: Kinded): boolean {
  return kindOf(r) === 'RECEIVES_COPY';
}
export function isInPerson(r: Kinded): boolean {
  return kindOf(r) === 'IN_PERSON_SIGNER';
}
export function isWitness(r: Kinded): boolean {
  return kindOf(r) === 'WITNESS';
}
/** A recipient a witness can attest for (C3 audit row 31: @aramo/sign-client's rule). */
export function isWitnessable(r: Kinded): boolean {
  return sharedWitnessable(kindOf(r));
}
/** The access code and the identity check apply to these kinds (they sign from a link). */
export function takesLinkChecks(r: Kinded): boolean {
  const k = kindOf(r);
  return k === 'SIGNER' || k === 'WITNESS';
}
/** Text delivery and the SMS code apply to a SIGNER only. */
export function takesMessaging(r: Kinded): boolean {
  return kindOf(r) === 'SIGNER';
}

/** The recipients a witness (`key`) may attest for. */
export function witnessTargets(list: readonly DraftRecipient[], key: string): DraftRecipient[] {
  return sharedWitnessTargets(list, key);
}

/** Clear a witness's target when it is gone or can no longer be witnessed. */
export function clearDanglingWitnesses(list: readonly DraftRecipient[]): DraftRecipient[] {
  const ok = new Set(list.filter(isWitnessable).map((r) => r.key));
  return list.map((r) =>
    isWitness(r) && r.witnessForKey && !ok.has(r.witnessForKey) ? { ...r, witnessForKey: null } : r,
  );
}

// C3 (audit rows 23, 24) — the access code and E.164 rules (@aramo/sign-client; the server's own).
export const ACCESS_CODE_MIN = ACCESS_CODE_MIN_LENGTH;
export const ACCESS_CODE_MAX = ACCESS_CODE_MAX_LENGTH;
/** 4 to 32 printable characters, after trimming (the server's rule). */
export const validAccessCode = isValidAccessCode;

/** E.164: a plus sign, a non-zero country digit, 8 to 15 digits in all. */
export function validPhone(phone: string): boolean {
  return isE164(phone.trim());
}
export const PHONE_HINT = SHARED_PHONE_HINT;
export function signingRecipients<T extends Kinded>(list: readonly T[]): T[] {
  return list.filter((r) => !isCopy(r));
}
export function copyRecipients<T extends Kinded>(list: readonly T[]): T[] {
  return list.filter(isCopy);
}

/** The lower-cased email, or null when there is none (an in-person signer). */
export function emailKey(email: string): string | null {
  const e = email.trim().toLowerCase();
  return e.length > 0 ? e : null;
}

/** True when another recipient already has this email (a missing email never duplicates). */
export function isDuplicateEmail(
  list: readonly Pick<DraftRecipient, 'key' | 'email'>[],
  email: string,
  exceptKey?: string,
): boolean {
  const k = emailKey(email);
  if (k === null) return false;
  return list.some((r) => r.key !== exceptKey && emailKey(r.email) === k);
}

/** C3 (audit row 22) — the server's email rule (@aramo/sign-client). */
export const validEmail = isValidEmail;

export type AddCheck = 'ok' | 'duplicate' | 'signers_full' | 'copies_full' | 'email_required';

/** Whether a recipient of `kind` with `email` can be added. */
export function checkAdd(
  list: readonly DraftRecipient[],
  kind: RecipientKind,
  email: string,
): AddCheck {
  if (kind === 'RECEIVES_COPY') {
    if (copyRecipients(list).length >= MAX_COPY_RECIPIENTS) return 'copies_full';
  } else if (signingRecipients(list).length >= MAX_RECIPIENTS) return 'signers_full';
  if (kind !== 'IN_PERSON_SIGNER' && emailKey(email) === null) return 'email_required';
  if (isDuplicateEmail(list, email)) return 'duplicate';
  return 'ok';
}

export type KindChange =
  | { readonly ok: true; readonly recipients: DraftRecipient[]; readonly dropsFields: boolean }
  | { readonly ok: false; readonly reason: 'signers_full' | 'copies_full' | 'email_required' };

/**
 * Change a recipient's kind. Moving to Copy drops their fields (a copy recipient has
 * none) and picks the default timing; leaving Copy clears the timing. Assign to me is
 * kept locally but only sent while the recipient is a SIGNER (recipientsToWire).
 */
export function changeKind(
  list: readonly DraftRecipient[],
  key: string,
  kind: RecipientKind,
): KindChange {
  const r = list.find((x) => x.key === key);
  if (!r || kindOf(r) === kind) return { ok: true, recipients: [...list], dropsFields: false };
  const others = list.filter((x) => x.key !== key);
  if (kind === 'RECEIVES_COPY') {
    if (copyRecipients(others).length >= MAX_COPY_RECIPIENTS)
      return { ok: false, reason: 'copies_full' };
  } else if (isCopy(r) && signingRecipients(others).length >= MAX_RECIPIENTS) {
    return { ok: false, reason: 'signers_full' };
  }
  if (kind !== 'IN_PERSON_SIGNER' && emailKey(r.email) === null)
    return { ok: false, reason: 'email_required' };
  const linkChecks = kind === 'SIGNER' || kind === 'WITNESS';
  const hasCode = r.accessCode !== undefined ? r.accessCode !== null : r.accessCodeSet === true;
  const next: DraftRecipient = {
    ...r,
    kind,
    copyDelivery: kind === 'RECEIVES_COPY' ? (r.copyDelivery ?? DEFAULT_COPY_DELIVERY) : null,
    witnessForKey: kind === 'WITNESS' ? (r.witnessForKey ?? null) : null,
    // A kind that does not sign from a link keeps no access code or identity check, and
    // only a SIGNER keeps text delivery (cleared on the server too).
    ...(!linkChecks && hasCode ? { accessCode: null } : {}),
    ...(!linkChecks && r.identityCheck ? { identityCheck: null, identityDirty: true } : {}),
    ...(!linkChecks && r.emailOtp === true ? { emailOtp: false } : {}),
    ...(kind !== 'SIGNER' && hasMessaging(r.messaging)
      ? { messaging: NO_MESSAGING, messagingDirty: true }
      : {}),
  };
  return {
    ok: true,
    recipients: clearDanglingWitnesses(list.map((x) => (x.key === key ? next : x))),
    dropsFields: kind === 'RECEIVES_COPY',
  };
}

/** Signing recipients in their order, then copy recipients (never part of the order). */
export function wireOrder<T extends Kinded>(list: readonly T[]): T[] {
  return [...signingRecipients(list), ...copyRecipients(list)];
}

export interface RecipientWire {
  readonly id?: string;
  readonly name: string;
  readonly email: string | null;
  readonly recipient_kind: RecipientKind;
  readonly copy_delivery?: CopyDelivery;
  readonly assign_to_me?: true;
  /** WITNESS only: the position, in this wire list, of the recipient it attests for. */
  readonly witness_for_index?: number | null;
  /** Only when changed here: a code sets it, null removes it. */
  readonly access_code?: string | null;
  /** Only when changed here: a method sets it, null clears it. */
  readonly identity_verification_method?: IdentityCheck | null;
  /** SIGN-FREE-PARITY-1 S3 — link signers only: the email code on or off (omitted keeps it). */
  readonly email_otp_required?: boolean;
}

/** The PUT …/recipients items, in wire order. */
export function recipientsToWire(list: readonly DraftRecipient[]): RecipientWire[] {
  const ordered = wireOrder(list);
  const position = new Map(ordered.map((r, i) => [r.key, i]));
  return ordered.map((r) => {
    const kind = kindOf(r);
    const email = emailKey(r.email) === null ? null : r.email.trim();
    const witnessFor = r.witnessForKey ? position.get(r.witnessForKey) : undefined;
    const code = r.accessCode;
    return {
      ...(r.serverId ? { id: r.serverId } : {}),
      name: r.name,
      email,
      recipient_kind: kind,
      ...(kind === 'RECEIVES_COPY'
        ? { copy_delivery: r.copyDelivery ?? DEFAULT_COPY_DELIVERY }
        : {}),
      ...(kind === 'SIGNER' && r.assignToMe === true ? { assign_to_me: true as const } : {}),
      ...(kind === 'WITNESS' ? { witness_for_index: witnessFor ?? null } : {}),
      ...(code === null || (typeof code === 'string' && takesLinkChecks(r))
        ? { access_code: code === null ? null : code.trim() }
        : {}),
      ...(r.identityDirty === true
        ? { identity_verification_method: takesLinkChecks(r) ? (r.identityCheck ?? null) : null }
        : {}),
      // Sent once set here or read from the server (absent keeps the stored value).
      ...(takesLinkChecks(r) && r.emailOtp !== undefined ? { email_otp_required: r.emailOtp } : {}),
    };
  });
}

/** Sender-facing copy for the role rules (client checks and the server's reasons): C3 — the
 * one copy in @aramo/sign-client (the shared refusal map includes it). */
export const ROLE_COPY = RECIPIENT_COPY;

/**
 * FP3-05 (SIGN-FREE-PARITY-1 S3 + the access code) — the sender-set checks on a recipient, as the
 * web review row writes them: " · access code" and " · email code" ('' when none). One place for
 * the app's Review step (a draft recipient) and the envelope page (the server's recipient).
 */
export function recipientCheckNotes(r: {
  readonly accessCodeSet?: boolean;
  readonly accessCode?: string | null;
  readonly emailOtp?: boolean;
  readonly access_code_set?: boolean | null;
  readonly email_otp_required?: boolean | null;
}): string {
  // A pending change wins over the stored flag: a string sets the code, null removes it.
  const accessCode = r.accessCode !== undefined ? r.accessCode !== null && r.accessCode !== '' : r.accessCodeSet === true || r.access_code_set === true;
  const emailCode = r.emailOtp === true || r.email_otp_required === true;
  return `${accessCode ? ' · access code' : ''}${emailCode ? ' · email code' : ''}`;
}

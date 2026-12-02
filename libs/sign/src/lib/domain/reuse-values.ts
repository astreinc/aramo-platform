// SIGN-REUSE-VALUES-1 (LOCKED 683e3565) L-3 — the record of a signer's choice to fill in from
// their last copy: one ledger event with the source envelope, the field count and the field keys
// (never a value), and one certificate line under that signer.

export const SIGNER_VALUES_REUSED_EVENT = 'SIGNER_VALUES_REUSED';

/** The event payload: keys only, no values. */
export interface SignerValuesReusedPayload {
  readonly source_envelope_id: string;
  /** ISO 8601. */
  readonly source_completed_at: string;
  readonly field_count: number;
  readonly field_keys: readonly string[];
}

/** The payload from the offered values (keys only: the values are dropped here). */
export function signerValuesReusedPayload(input: { source_envelope_id: string; source_completed_at: Date | string; values: ReadonlyArray<{ field_key: string }> }): SignerValuesReusedPayload {
  const keys = input.values.map((v) => v.field_key);
  return {
    source_envelope_id: input.source_envelope_id,
    source_completed_at: typeof input.source_completed_at === 'string' ? input.source_completed_at : input.source_completed_at.toISOString(),
    field_count: keys.length,
    field_keys: keys,
  };
}

/** The certificate line, or null when the payload is not one this event writes. */
export function reusedValuesCertificateLine(payload: unknown): string | null {
  if (payload === null || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  const id = p['source_envelope_id'];
  const at = p['source_completed_at'];
  if (typeof id !== 'string' || id.length === 0) return null;
  const date = typeof at === 'string' && !Number.isNaN(new Date(at).getTime()) ? new Date(at).toISOString().slice(0, 10) : 'unknown';
  return `Pre-filled from envelope ${id.slice(0, 8)} (completed ${date}) at the signer's choice; values reviewed before signing.`;
}

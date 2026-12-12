// SIGN-CORRECT-1 — POST /v1/sign/sender/envelopes/{id}/correct with the last-read ETag. A 412
// means the envelope changed since it was read: the screen refreshes, never resubmits (like Void).
// A refusal reads the shared correction copy for its details.reason (CORRECTION_REFUSAL_COPY),
// else the shared refusal copy.
import { CORRECTION_REFUSAL_COPY, correctionPausedByOtherCopy, type CorrectionOperation } from '@aramo/sign-client';

import { isApiError } from '../../api/errors';
import type { components } from '../../api/generated/sign';
import { refusalMessage } from '../../api/refusalMessages';
import type { WorkspaceClient } from '../../api/workspaceClient';
import type { DetailWithEtag } from '../inbox/queries';

export type CorrectOutcome =
  | { readonly kind: 'corrected'; readonly value: DetailWithEtag }
  | { readonly kind: 'stale' }
  | { readonly kind: 'refused'; readonly message: string };

/** The words for a refused correction: the shared correction copy first. */
export function correctionRefusalText(reason: string, code: string): string {
  const copy = (CORRECTION_REFUSAL_COPY as Readonly<Record<string, string>>)[reason];
  return copy ?? refusalMessage({ reason, code });
}

export async function correctEnvelope(
  workspace: WorkspaceClient,
  current: DetailWithEtag,
  operations: readonly CorrectionOperation[],
): Promise<CorrectOutcome> {
  try {
    const r = await workspace.callWithMeta('/v1/sign/sender/envelopes/{id}/correct', 'post', {
      path: { id: current.detail.id },
      body: { operations: operations as unknown as components['schemas']['SenderCorrectionOperation'][] },
      ifMatch: current.etag ?? { id: current.detail.id, revision: current.detail.revision ?? 1 },
    });
    return { kind: 'corrected', value: { detail: r.data, etag: r.etag } };
  } catch (e) {
    if (isApiError(e) && (e.status === 412 || e.is('revision_mismatch', 'precondition_required'))) return { kind: 'stale' };
    if (isApiError(e)) {
      if (e.isNetwork) return { kind: 'refused', message: refusalMessage(e) };
      return { kind: 'refused', message: correctionRefusalText(e.reason, e.code) };
    }
    return { kind: 'refused', message: refusalMessage({ reason: 'unknown', code: 'unknown' }) };
  }
}

// ── SIGN-CORRECT-1 A2 (LOCKED 2026-12-10) — pause signing while correcting ──

export type StartOutcome = { readonly kind: 'started'; readonly value: DetailWithEtag } | { readonly kind: 'refused'; readonly message: string };

/** The editor opens: signing pauses. Someone else's live pause is refused with who holds it. */
export async function startCorrection(workspace: WorkspaceClient, envelopeId: string): Promise<StartOutcome> {
  try {
    const r = await workspace.callWithMeta('/v1/sign/sender/envelopes/{id}/correction/start', 'post', { path: { id: envelopeId } });
    return { kind: 'started', value: { detail: r.data, etag: r.etag } };
  } catch (e) {
    if (isApiError(e)) {
      if (e.reason === 'correction_paused_by_other') {
        const name = e.details['paused_by_name'];
        return { kind: 'refused', message: correctionPausedByOtherCopy(typeof name === 'string' ? name : null) };
      }
      return { kind: 'refused', message: correctionRefusalText(e.reason, e.code) };
    }
    return { kind: 'refused', message: refusalMessage({ reason: 'unknown', code: 'unknown' }) };
  }
}

/** Keeps the pause alive; 'ended' when it already ended (timed out, or ended by an admin). */
export async function heartbeatCorrection(workspace: WorkspaceClient, envelopeId: string): Promise<'alive' | 'ended' | 'unknown'> {
  try {
    await workspace.call('/v1/sign/sender/envelopes/{id}/correction/heartbeat', 'post', { path: { id: envelopeId } });
    return 'alive';
  } catch (e) {
    return isApiError(e) && e.reason === 'correction_pause_ended' ? 'ended' : 'unknown';
  }
}

/** Leaving without saving: signing resumes. Never throws. */
export async function cancelCorrection(workspace: WorkspaceClient, envelopeId: string): Promise<void> {
  await workspace.call('/v1/sign/sender/envelopes/{id}/correction/cancel', 'post', { path: { id: envelopeId } }).catch(() => undefined);
}

export type EndOutcome = { readonly kind: 'ended'; readonly value: DetailWithEtag } | { readonly kind: 'refused'; readonly message: string };

/** D-3 — a Sign admin / owner ends someone's correction pause; signing resumes. */
export async function endCorrection(workspace: WorkspaceClient, envelopeId: string): Promise<EndOutcome> {
  try {
    const r = await workspace.callWithMeta('/v1/sign/sender/envelopes/{id}/correction/end', 'post', { path: { id: envelopeId } });
    return { kind: 'ended', value: { detail: r.data, etag: r.etag } };
  } catch (e) {
    if (isApiError(e)) return { kind: 'refused', message: e.isNetwork ? refusalMessage(e) : correctionRefusalText(e.reason, e.code) };
    return { kind: 'refused', message: refusalMessage({ reason: 'unknown', code: 'unknown' }) };
  }
}

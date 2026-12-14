import { randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { MAX_PDF_BYTES } from '@aramo/sign-client';
import {
  type DocumentStoragePort,
  type PutOwnedSourceInput,
  type PutOwnedSourceResult,
} from '@aramo/sign';

import { isSignBucketKey, isSignLegacyRenderKey, isSignSourceKey, signSourceKey } from './custody/sign-artifact-storage.config.js';
import { SignArtifactStore } from './custody/sign-artifact-store.js';

// PX-V1 F1 (D-1) — the E-Sign DocumentStoragePort. OWNED source PDFs live in Sign's OWN
// storage (never the documents schema), addressed by an opaque key. E-Sign owns these bytes
// end to end (Independent-Digital-Signature-Platform Directive §16).
//
// SX-2 (Executed-Artifact Custody and Isolation v1.0) — sources are written to the dedicated
// Sign artifact bucket under `tenants/<tenant>/envelopes/<envelope>/source/<object_id>`.
//
// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-3 (D-4 per-service
// bucket access) — the Sign bucket ONLY: every write, read and delete goes to the Sign bucket
// (SIGN_ARTIFACT_BUCKET, required at boot). Sign never reads, writes or deletes in the platform
// (ATS) bucket: a legacy `esign/source/…` key — copied into the Sign bucket by the A3-6 copy job,
// see legacySourceKeyToSignKey — is refused (fail closed).
// Client Rule Consolidation C3 (audit row 25) — the 25 MiB ceiling both Sign clients check.
const MAX_SOURCE_BYTES = MAX_PDF_BYTES;

export class NotASignBucketKeyError extends Error {
  constructor() {
    super('not a Sign-bucket source key: Sign reads only its own bucket (Documents Amendment A3-3 — run the A3-6 copy job for legacy esign/source keys)');
    this.name = 'NotASignBucketKeyError';
  }
}

@Injectable()
export class EsignObjectStorageDocumentAdapter implements DocumentStoragePort {
  constructor(private readonly signStore: SignArtifactStore) {}

  private store(): SignArtifactStore {
    if (!this.signStore.enabled) throw new Error('Sign artifact bucket is not configured (SIGN_ARTIFACT_BUCKET unset)');
    return this.signStore;
  }

  plannedSourceKey(tenant_id: string, envelope_id: string, object_id: string): string {
    return signSourceKey(tenant_id, envelope_id, object_id);
  }

  async putOwnedSource(input: PutOwnedSourceInput): Promise<PutOwnedSourceResult> {
    const body = Buffer.from(input.bytes);
    const object_id = input.object_id !== undefined && /^[0-9a-f-]{36}$/i.test(input.object_id) ? input.object_id : randomUUID();
    const source_object_key = this.plannedSourceKey(input.tenant_id, input.envelope_id, object_id);
    const put = await this.store().putSource({ key: source_object_key, body, content_type: input.content_type });
    return { source_object_key, byte_size: body.byteLength, source_sha256: put.sha256 };
  }

  async getOwnedSource(source_object_key: string): Promise<Uint8Array> {
    if (!isSignBucketKey(source_object_key)) throw new NotASignBucketKeyError();
    return new Uint8Array(await this.store().get(source_object_key, undefined, MAX_SOURCE_BYTES));
  }

  // Sign Mobile D-W6-3 — the source bytes of a deleted draft document. SX-2: only source keys
  // are deletable, and only the current object (never a version).
  async deleteOwnedSource(source_object_key: string): Promise<void> {
    if (!isSignBucketKey(source_object_key)) throw new NotASignBucketKeyError();
    if (!isSignSourceKey(source_object_key)) throw new Error('not an E-Sign source object key');
    await this.store().deleteSource(source_object_key);
  }

  // Documents Amendment A4-3 — a never-sent legacy render's PDF (account deletion).
  async deleteLegacyRender(object_key: string): Promise<void> {
    if (!isSignLegacyRenderKey(object_key)) throw new Error('not a Sign legacy render object key');
    await this.store().deleteLegacyRender(object_key);
  }
}

import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE } from '@aramo/common';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// DOC-3 boundary 1 — esign schema/trigger proofs on real Postgres 17. The esign
// schema is self-contained (Documents refs are opaque UUIDs, no FK), so this
// globs ONLY the module's own migrations.

const ROOT = resolve(__dirname, '../../../..');

function esignMigrations(): string[] {
  const dir = resolve(ROOT, 'libs/sign/prisma/migrations');
  return readdirSync(dir)
    .filter((n) => /^\d/.test(n))
    .sort()
    .map((n) => resolve(dir, n, 'migration.sql'));
}

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('DOC-3 esign schema — real Postgres 17', () => {
  let container: StartedPostgreSqlContainer;
  let db: Client;

  const TENANT = randomUUID();
  const ACTOR = randomUUID();

  async function newEnvelope(status = 'DRAFT'): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO "sign"."SignatureEnvelope" (id, tenant_id, subject, status, execution_mode, created_by)
       VALUES ($1,$2,'Offer letter',$3,'SINGLE_SIGNATURE',$4)`,
      [id, TENANT, status, ACTOR],
    );
    return id;
  }

  async function appendEvent(envelopeId: string, prevHash: string | null, hash: string): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO "sign"."SignatureEvent" (id, tenant_id, envelope_id, event_type, actor_type, previous_event_hash, event_hash)
       VALUES ($1,$2,$3,'ENVELOPE_CREATED','SYSTEM',$4,$5)`,
      [id, TENANT, envelopeId, prevHash, hash],
    );
    return id;
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    db = new Client({ connectionString: container.getConnectionUri() });
    await db.connect();
    for (const m of esignMigrations()) await db.query(readFileSync(m, 'utf8'));
  }, 120_000);

  afterAll(async () => {
    await db?.end();
    await container?.stop();
  });

  it('creates the sign schema with its eighty-six tables', async () => {
    const r = await db.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'sign'`,
    );
    // Collation-independent set comparison.
    expect([...r.rows.map((x) => x.table_name)].sort()).toEqual(
      [
        'EnvelopeDocument',
        'ExecutedAccessGrant', // Aramo Sign launch — signer signed-copy access
        'ExecutedDocument', // DOC-4 (R-4-3)
        'ExecutionCertificate', // DOC-4 (R-4-6)
        'IdempotencyKey',
        'NotificationDelivery',
        'OutboxEvent',
        'Signer',
        'SignatureEnvelope',
        'SignatureEvent',
        'SignatureField',
        'SignerDisclosureAcceptance',
        'SigningSession',
        // Sign Unified Product S-4 — application registry, installations, credentials.
        'SignAccessToken',
        'SignApplication',
        'SignCredential',
        'SignInstallation',
        'SignRoleMapping',
        // Sign Unified Product S-5 — webhook subscriptions + per-subscription delivery.
        'SignWebhookDelivery',
        'SignWebhookSubscription',
        // Sign Unified Product S-7 — the recipient inbox.
        'SignRecipientBinding',
        // M-A17 — a recipient's "Delete from my inbox" (per user; never part of purge).
        'RecipientInboxRemoval',
        // Personal Free v1.1 §6.4 — abuse reports.
        'AbuseReport',
        // Aramo Sign Mobile (M-A3 §4/§5/§7) — idempotency, saved signatures, contacts.
        'SignIdempotencyKey',
        'SignSavedSignature',
        'SignContact',
        // Aramo Sign Mobile (M-A3 §1/§2/§9) — notification feed, devices, preferences, push.
        'SignNotificationOutbox',
        'SignUserNotification',
        'SignPushDevice',
        'SignNotificationPreference',
        'SignPushJob',
        'SignConvenienceDataPurge',
        // Aramo Sign Mobile (D-W6-2) — page sizes of a source document.
        'SignEnvelopeDocumentPages',
        // Privacy Notice 1.1 remediation (E-1 to E-4) — verified deletion requests, sweep audit.
        'SignConvenienceDeletionRequest',
        'SignRetentionSweep',
        // Retention and Purge directive (ebd41d99) — setting, setting history, ledger redaction, per-party delete.
        'SignTenantRetentionPolicy',
        'SignTenantRetentionPolicyEvent',
        'SignatureEventRedaction',
        'SignEnvelopePartyDeletion',
        // Feature-Parity §1.10 — per-organization branding (logo, colours, display name).
        'SignTenantBranding',
        // Feature-Parity Directive v1.0 §1.18 — RFC 3161 trusted timestamps.
        'SignTrustedTimestamp',
        // Feature-Parity §1.7–§1.9 — recipient messaging choice, deliveries, opt-outs, SMS codes.
        'SignRecipientMessaging',
        'SignMessageDelivery',
        'SignMessagingOptOut',
        'SignRecipientOtpChallenge',
        // Feature-Parity §1.15 — the PAdES document seal of an executed document.
        'ExecutedDocumentSeal',
        // Feature-Parity §1.16 / §1.19 (Amendment A1) — QES requirements and India e-stamp orders.
        'SignQesSignature',
        'SignEstampOrder',
        // Feature-Parity §1.9 + A1 — recipient identity verification.
        'SignRecipientIdentityVerification',
        // Feature-Parity §1.14 — payment collection (Stripe Connect).
        'SignPaymentAccount',
        'SignPayment',
        'SignPaymentRefund',
        'SignPaymentWebhookEvent',
        // Aramo Sign Mobile M-A12 W1-E / W1-F — profile, settings, app-issue metadata, favorites.
        'SignUserProfile',
        'SignUserSettings',
        'SignAppIssueReport',
        'SignUserFavorite',
        // SIGN-FREE-PARITY-1 S7 — a user's own folders and what they hold.
        'SignUserFolder',
        'SignUserFolderItem',
        // SIGN-FREE-PARITY-1 S6 — connected cloud storage accounts and pending OAuth connects.
        'SignCloudConnection',
        'SignCloudOAuthState',
        // SIGN-FREE-PARITY-1 A6 — provenance, auto-save jobs and saved copies.
        'SignCloudDocumentOrigin',
        'SignCloudAutoSave',
        'SignCloudSavedCopy',
        // SIGN-CORRECT-1 — the append-only record of recipient corrections.
        'SignRecipientCorrection',
        // SMS-CONSENT-1 — the organization certification, a user's own number and consent, its codes.
        'SignSmsCertification',
        'SignUserSmsConsent',
        'SignUserSmsCode',
        // Aramo Sign Mobile M-A13 R-1b — the append-only corrected reissue.
        'ExecutedDocumentReissue',
        'ExecutionCertificateReissue',
        // SIGN-CORRECT-1 A2 — signing paused while the sender corrects.
        'SignEnvelopeCorrectionPause',
        // Public API Phase 1 (R-2, R-5) — user grants, codes, refresh tokens, rate windows.
        'SignUserGrant',
        'SignAuthorizationCode',
        'SignRefreshToken',
        'SignApiRateWindow',
        // MCP Phase 2 (R-7, R-8) — agent confirmations and signed-copy links.
        'SignAgentConfirmation',
        'SignAgentDownloadLink',
        // Org Microsoft SharePoint Phase 3 R-7 — organization filing library, jobs and filed copies.
        'SignSharePointFiling',
        // D-7(b) S4b — the Personal risk state moved from identity into Sign.
        'TenantRiskState',
        'SignSharePointFilingJob',
        'SignSharePointFiledCopy',
        // Documents Amendment A4-1 — the append-only archive of the pre-A2 render records.
        'LegacyRenderRecord',
        // FORMS-1 — public forms, their responses and the email-code challenges.
        'SignForm',
        'SignFormResponse',
        'SignFormEmailChallenge',
        // COMMERCE-OWNER-1 S5 (R-8, F-3) — the Sign usage outbox the relay drains to commerce-service.
        'UsageOutbox',
      ].sort(),
    );
  });

  it('rejects an invalid envelope status (CHECK vocab)', async () => {
    await expect(newEnvelope('NONSENSE')).rejects.toThrow(/status_check|violates check/i);
  });

  // PX-V1 F1 (D-1) — EnvelopeDocument source-mode ownership.
  it('accepts an OWNED source document with no Documents refs, and enforces the mode shape', async () => {
    const env = await newEnvelope();
    const insertDoc = (cols: {
      source_mode: string;
      document_ref: string | null;
      document_revision_ref: string | null;
      source_object_key: string | null;
    }) =>
      db.query(
        `INSERT INTO "sign"."EnvelopeDocument"
           (id, tenant_id, envelope_id, source_mode, document_ref, document_revision_ref, source_object_key, title, source_sha256, ordinal)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'agreement.pdf','sha',1)`,
        [randomUUID(), TENANT, env, cols.source_mode, cols.document_ref, cols.document_revision_ref, cols.source_object_key],
      );

    // OWNED with an object key and NULL Documents refs — the standalone path — is accepted.
    await expect(
      insertDoc({ source_mode: 'OWNED', document_ref: null, document_revision_ref: null, source_object_key: 'esign/source/t/e/obj' }),
    ).resolves.toBeDefined();

    // OWNED without an object key violates the shape CHECK (fail-closed).
    await expect(
      insertDoc({ source_mode: 'OWNED', document_ref: null, document_revision_ref: null, source_object_key: null }),
    ).rejects.toThrow(/source_shape_check|violates check/i);

    // CORE_REF without revision refs violates the shape CHECK (legacy path stays strict).
    await expect(
      insertDoc({ source_mode: 'CORE_REF', document_ref: null, document_revision_ref: null, source_object_key: null }),
    ).rejects.toThrow(/source_shape_check|owned_only_check|violates check/i);

    // Documents Amendment A3-3 — CORE_REF is retired: even a well-formed CORE_REF row is refused by
    // EnvelopeDocument_owned_only_check, and a document inserted without a mode is OWNED.
    await expect(
      insertDoc({ source_mode: 'CORE_REF', document_ref: randomUUID(), document_revision_ref: randomUUID(), source_object_key: null }),
    ).rejects.toThrow(/EnvelopeDocument_owned_only_check/);
    const defaulted = randomUUID();
    await db.query(
      `INSERT INTO "sign"."EnvelopeDocument" (id, tenant_id, envelope_id, source_object_key, title, source_sha256, ordinal) VALUES ($1,$2,$3,'k','a.pdf','sha',2)`,
      [defaulted, TENANT, env],
    );
    expect((await db.query(`SELECT source_mode FROM "sign"."EnvelopeDocument" WHERE id = $1`, [defaulted])).rows[0]).toEqual({ source_mode: 'OWNED' });
    // A converted row (the A3-6 copy job's single UPDATE: CORE_REF → OWNED with its Sign-bucket key)
    // passes the constraint, and VALIDATE CONSTRAINT then proves no CORE_REF row is left.
    await db.query(`ALTER TABLE "sign"."EnvelopeDocument" VALIDATE CONSTRAINT "EnvelopeDocument_owned_only_check"`);

    // An unknown mode is rejected by the mode CHECK.
    await expect(
      insertDoc({ source_mode: 'NONSENSE', document_ref: null, document_revision_ref: null, source_object_key: 'k' }),
    ).rejects.toThrow(/source_mode_check|violates check/i);
  });

  it('SignatureEvent is append-only: UPDATE and DELETE are rejected', async () => {
    const env = await newEnvelope();
    const evId = await appendEvent(env, null, 'h0');
    await expect(
      db.query(`UPDATE "sign"."SignatureEvent" SET event_type = 'X' WHERE id = $1`, [evId]),
    ).rejects.toThrow(/append-only/i);
    await expect(db.query(`DELETE FROM "sign"."SignatureEvent" WHERE id = $1`, [evId])).rejects.toThrow(/append-only/i);
  });

  it('records a hash chain across events (previous_event_hash links)', async () => {
    const env = await newEnvelope();
    await appendEvent(env, null, 'hash-a');
    await appendEvent(env, 'hash-a', 'hash-b');
    const r = await db.query(
      `SELECT previous_event_hash, event_hash FROM "sign"."SignatureEvent" WHERE envelope_id = $1 ORDER BY occurred_at`,
      [env],
    );
    // The second event chains from the first.
    const chained = r.rows.find((x) => x.event_hash === 'hash-b');
    expect(chained?.previous_event_hash).toBe('hash-a');
  });

  it('enforces the signer signing_order unique tuple per envelope', async () => {
    const env = await newEnvelope();
    const mkSigner = (order: number) =>
      db.query(
        `INSERT INTO "sign"."Signer" (id, tenant_id, envelope_id, email, name, signing_order, status)
         VALUES ($1,$2,$3,'a@b.com','A',$4,'PENDING')`,
        [randomUUID(), TENANT, env, order],
      );
    await mkSigner(1);
    await expect(mkSigner(1)).rejects.toThrow(/unique|duplicate/i);
  });

  it('OutboxEvent carries durable delivery retry state (DEC-A: attempt/backoff/diagnostic)', async () => {
    const cols = await db.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema='sign' AND table_name='OutboxEvent'`,
    );
    const names = cols.rows.map((x) => x.column_name);
    expect(names).toEqual(
      expect.arrayContaining(['attempt_count', 'next_attempt_at', 'last_attempt_at', 'last_error_code']),
    );
  });

  it('stores only a SigningSession token hash (unique), never a raw token column', async () => {
    const env = await newEnvelope();
    const signerId = randomUUID();
    await db.query(
      `INSERT INTO "sign"."Signer" (id, tenant_id, envelope_id, email, name, signing_order, status)
       VALUES ($1,$2,$3,'a@b.com','A',1,'PENDING')`,
      [signerId, TENANT, env],
    );
    const cols = await db.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema='sign' AND table_name='SigningSession'`,
    );
    const names = cols.rows.map((x) => x.column_name);
    expect(names).toContain('token_hash');
    expect(names).not.toContain('token');
    expect(names).not.toContain('raw_token');
  });

  // SMS-CONSENT-1 (migration 20261128100000_sign_sms_consent_1).
  it('SignSmsCertification is append-only: one current row per tenant, withdrawn once, never deleted', async () => {
    const tenant = randomUUID();
    const id = randomUUID();
    const insert = (rowId: string) =>
      db.query(`INSERT INTO "sign"."SignSmsCertification" (id, tenant_id, certified_by_user_id, wording_version) VALUES ($1,$2,$3,'2026-11-28')`, [rowId, tenant, ACTOR]);
    await insert(id);
    // A second current certification for the same tenant violates the partial unique index.
    await expect(insert(randomUUID())).rejects.toThrow(/unique|duplicate/i);
    // Only the withdrawal may be written, and only with who withdrew it.
    await expect(db.query(`UPDATE "sign"."SignSmsCertification" SET wording_version='2027-01-01' WHERE id=$1`, [id])).rejects.toThrow(/append-only|check/i);
    await expect(db.query(`UPDATE "sign"."SignSmsCertification" SET withdrawn_at=now() WHERE id=$1`, [id])).rejects.toThrow(/withdrawal_check|violates check/i);
    await db.query(`UPDATE "sign"."SignSmsCertification" SET withdrawn_at=now(), withdrawn_by_user_id=$2 WHERE id=$1`, [id, ACTOR]);
    await expect(db.query(`UPDATE "sign"."SignSmsCertification" SET withdrawn_by_user_id=$2 WHERE id=$1`, [id, randomUUID()])).rejects.toThrow(/immutable|check/i);
    await expect(db.query(`DELETE FROM "sign"."SignSmsCertification" WHERE id=$1`, [id])).rejects.toThrow(/never deleted|check/i);
    // Withdrawn ⇒ a new certification is allowed.
    await expect(insert(randomUUID())).resolves.toBeDefined();
  });

  it('SignUserSmsConsent: E.164 number, channel vocabulary, consent only on a verified number', async () => {
    const put = (vals: { phone?: string; verified?: boolean; consented?: boolean; channel?: string | null }) =>
      db.query(
        `INSERT INTO "sign"."SignUserSmsConsent" (user_id, phone_e164, phone_verified_at, consented_at, consent_wording_version, consent_channel)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          randomUUID(),
          vals.phone ?? '+14155550123',
          vals.verified ? new Date() : null,
          vals.consented ? new Date() : null,
          vals.consented ? '2026-11-28' : null,
          vals.channel === undefined ? (vals.consented ? 'WEB' : null) : vals.channel,
        ],
      );
    await expect(put({})).resolves.toBeDefined();
    await expect(put({ verified: true, consented: true, channel: 'SIGNUP' })).resolves.toBeDefined();
    await expect(put({ phone: '4155550123' })).rejects.toThrow(/phone_check|violates check/i);
    await expect(put({ verified: true, consented: true, channel: 'EMAIL' })).rejects.toThrow(/channel_check|violates check/i);
    await expect(put({ verified: false, consented: true })).rejects.toThrow(/consent_shape_check|violates check/i);
  });

  it('SignUserSmsCode keeps only a code hash, with a status vocabulary', async () => {
    const cols = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema='sign' AND table_name='SignUserSmsCode'`);
    const names = cols.rows.map((x) => x.column_name);
    expect(names).toContain('code_hash');
    expect(names).not.toContain('code');
    expect(names).not.toContain('phone_e164');
    await expect(
      db.query(`INSERT INTO "sign"."SignUserSmsCode" (id, user_id, phone_hash, code_hash, status, expires_at) VALUES ($1,$2,'h','c','NONSENSE', now())`, [randomUUID(), randomUUID()]),
    ).rejects.toThrow(/status_check|violates check/i);
  });

  // SIGN-CORRECT-1 (migration 20261201100000_sign_correct_1).
  it('Signer accepts REMOVED; SignRecipientCorrection is append-only except the purge redaction', async () => {
    const env = await newEnvelope('SENT');
    const signer = randomUUID();
    await db.query(`INSERT INTO "sign"."Signer" (id, tenant_id, envelope_id, email, name, signing_order, status) VALUES ($1,$2,$3,'a@x.test','A',1,'PENDING')`, [signer, TENANT, env]);
    await db.query(`UPDATE "sign"."Signer" SET status='REMOVED' WHERE id=$1`, [signer]);
    await expect(db.query(`UPDATE "sign"."Signer" SET status='GONE' WHERE id=$1`, [signer])).rejects.toThrow(/status_check|violates check/i);

    const id = randomUUID();
    await db.query(
      `INSERT INTO "sign"."SignRecipientCorrection" (id, tenant_id, envelope_id, signer_id, operation, from_name, from_email, corrected_by) VALUES ($1,$2,$3,$4,'REMOVED','A','a@x.test',$5)`,
      [id, TENANT, env, signer, ACTOR],
    );
    // The shape follows the operation.
    await expect(
      db.query(`INSERT INTO "sign"."SignRecipientCorrection" (id, tenant_id, envelope_id, signer_id, operation, to_name, corrected_by) VALUES ($1,$2,$3,$4,'REMOVED','B',$5)`, [randomUUID(), TENANT, env, signer, ACTOR]),
    ).rejects.toThrow(/shape_check|violates check/i);
    // No ordinary edit, no delete.
    await expect(db.query(`UPDATE "sign"."SignRecipientCorrection" SET from_name='Other' WHERE id=$1`, [id])).rejects.toThrow(/append-only/i);
    await expect(db.query(`UPDATE "sign"."SignRecipientCorrection" SET operation='CHANGED' WHERE id=$1`, [id])).rejects.toThrow(/append-only|check/i);
    await expect(db.query(`DELETE FROM "sign"."SignRecipientCorrection" WHERE id=$1`, [id])).rejects.toThrow(/append-only/i);
    // The retention redaction is admitted (every name / email to [redacted] at once).
    await db.query(`UPDATE "sign"."SignRecipientCorrection" SET from_name='[redacted]', from_email='[redacted]' WHERE id=$1`, [id]);
    const row = await db.query(`SELECT from_name, from_email FROM "sign"."SignRecipientCorrection" WHERE id=$1`, [id]);
    expect(row.rows[0]).toEqual({ from_name: '[redacted]', from_email: '[redacted]' });
  });

  it('ExecutedAccessGrant has revoked_at; NotificationDelivery accepts RECIPIENT_REMOVED', async () => {
    const cols = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema='sign' AND table_name='ExecutedAccessGrant'`);
    expect(cols.rows.map((x) => x.column_name)).toContain('revoked_at');
    const env = await newEnvelope('SENT');
    await db.query(`INSERT INTO "sign"."NotificationDelivery" (id, tenant_id, envelope_id, notification_kind, status) VALUES ($1,$2,$3,'RECIPIENT_REMOVED','SENT')`, [randomUUID(), TENANT, env]);
  });
});


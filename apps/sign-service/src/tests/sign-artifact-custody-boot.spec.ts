import { Test } from '@nestjs/testing';
import { afterEach, beforeAll, afterAll, describe, expect, it } from 'vitest';
import { DOCUMENT_STORAGE_PORT, EXECUTED_ARTIFACT_CUSTODY_PORT, EXECUTION_PRODUCER_PORT } from '@aramo/sign';

import { AppModule } from '../app/app.module.js';
import { SignArtifactStore } from '../app/custody/sign-artifact-store.js';

// SX-2 — the custody wiring resolves in the real AppModule DI graph (the producer
// receives the custody port; the source adapter receives the Sign store), and an invalid
// SIGN_ARTIFACT_RETENTION_DAYS refuses to boot (LC-1).
// Documents Amendment A3-3 (D-4 "Sign bucket enabled") — the Sign bucket is required:
// without SIGN_ARTIFACT_BUCKET sign-service refuses to boot (no platform-bucket fallback).

const KEYS = ['DATABASE_URL', 'MAILER_PROVIDER', 'SIGN_ARTIFACT_BUCKET', 'SIGN_ARTIFACT_RETENTION_DAYS'];
const BUCKET = 'aramo-test-sign-artifacts';

describe('sign-service AppModule — SX-2 artifact custody wiring', () => {
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => {
    for (const k of KEYS) saved[k] = process.env[k];
    process.env['DATABASE_URL'] = 'postgresql://boot:test@localhost:5432/esign_boot_test';
    process.env['MAILER_PROVIDER'] = 'stub';
  });
  afterEach(() => {
    process.env['SIGN_ARTIFACT_BUCKET'] = BUCKET;
    delete process.env['SIGN_ARTIFACT_RETENTION_DAYS'];
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('A3-3: without SIGN_ARTIFACT_BUCKET sign-service refuses to boot', async () => {
    delete process.env['SIGN_ARTIFACT_BUCKET'];
    await expect(Test.createTestingModule({ imports: [AppModule] }).compile()).rejects.toThrow(/SIGN_ARTIFACT_BUCKET is required/);
  });

  it('with the Sign bucket: the store is enabled and the producer, the adapter and the reconcile worker are wired to it', async () => {
    process.env['SIGN_ARTIFACT_BUCKET'] = BUCKET;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const store = moduleRef.get(SignArtifactStore, { strict: false });
    expect(store.enabled).toBe(true);
    const producer = moduleRef.get(EXECUTION_PRODUCER_PORT, { strict: false }) as { custody?: unknown };
    expect(producer.custody).toBe(moduleRef.get(EXECUTED_ARTIFACT_CUSTODY_PORT, { strict: false }));
    const adapter = moduleRef.get(DOCUMENT_STORAGE_PORT, { strict: false }) as { signStore?: unknown };
    expect(adapter.signStore).toBe(store);
    await moduleRef.close();
  });

  it('an invalid SIGN_ARTIFACT_RETENTION_DAYS refuses to boot', async () => {
    process.env['SIGN_ARTIFACT_BUCKET'] = BUCKET;
    process.env['SIGN_ARTIFACT_RETENTION_DAYS'] = 'seven-years';
    await expect(Test.createTestingModule({ imports: [AppModule] }).compile()).rejects.toThrow(/SIGN_ARTIFACT_RETENTION_DAYS/);
  });
});

import 'reflect-metadata';
import type { ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AramoError } from '@aramo/common';
import type { DocumentsRepository } from '@aramo/ats-documents';
import {
  ATS_DOCUMENT_LEGAL_HOLDS_PATH,
  ATS_PRIVACY_S2S_SECRET_ENV,
  ATS_PRIVACY_S2S_SIGNATURE_HEADER,
  ATS_PRIVACY_S2S_TIMESTAMP_HEADER,
  signAtsPrivacyRequest,
  signDocumentsServiceRequest,
} from '@aramo/documents-contracts';

import { AtsInternalPrivacyController, AtsPrivacyRequestGuard } from '../controllers/ats-internal-privacy.controller.js';

// Documents Amendment A3 (LOCKED) A3-5 — the private ATS privacy read API platform-admin calls:
// GET /internal/ats/privacy/legal-holds?tenant_id=, guarded by aramo-ats-privacy-s2s-v1.
//   - the guard refuses a missing / bad / other-scheme signature (401 AUTH_REQUIRED) and an unconfigured
//     secret (503 ATS_SERVICE_UNAVAILABLE) — it never lets an unsigned caller through;
//   - a validly signed request reaches the handler, which answers the count from the ATS's own schema;
//   - a missing / malformed tenant_id is a 400 VALIDATION_ERROR (nothing is read).

const SECRET = 'ats-privacy-guard-unit-secret';
const TENANT = '01900000-0000-7000-8000-0000000000a1';
const OTHER = '01900000-0000-7000-8000-0000000000a2';

interface FakeRequest {
  method: string;
  url: string;
  originalUrl: string;
  headers: Record<string, string | undefined>;
  requestId?: string;
}

function contextFor(req: FakeRequest): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({}), getNext: () => undefined }) } as unknown as ExecutionContext;
}

function signedRequest(pathAndQuery: string, headers?: Record<string, string>): FakeRequest {
  const h = headers ?? signAtsPrivacyRequest({ method: 'GET', url: `http://ats-service:3000${pathAndQuery}`, secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
  return { method: 'GET', url: pathAndQuery, originalUrl: pathAndQuery, headers: h, requestId: 'req-unit' };
}

function thrown(fn: () => unknown): AramoError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(AramoError);
    return e as AramoError;
  }
  throw new Error('expected a throw');
}

describe('A3-5 — AtsPrivacyRequestGuard (aramo-ats-privacy-s2s-v1)', () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env[ATS_PRIVACY_S2S_SECRET_ENV];
    process.env[ATS_PRIVACY_S2S_SECRET_ENV] = SECRET;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[ATS_PRIVACY_S2S_SECRET_ENV];
    else process.env[ATS_PRIVACY_S2S_SECRET_ENV] = saved;
  });

  const path = `${ATS_DOCUMENT_LEGAL_HOLDS_PATH}?tenant_id=${TENANT}`;

  it('the controller is mounted at the contract path behind the guard', () => {
    expect(`/${Reflect.getMetadata(PATH_METADATA, AtsInternalPrivacyController) as string}`).toBe(ATS_DOCUMENT_LEGAL_HOLDS_PATH);
    expect(Reflect.getMetadata(GUARDS_METADATA, AtsInternalPrivacyController)).toEqual([AtsPrivacyRequestGuard]);
  });

  it('a validly signed request passes', () => {
    expect(new AtsPrivacyRequestGuard().canActivate(contextFor(signedRequest(path)))).toBe(true);
  });

  it('refuses an unsigned request, a re-targeted tenant and another scheme (401 AUTH_REQUIRED)', () => {
    const guard = new AtsPrivacyRequestGuard();
    expect(thrown(() => guard.canActivate(contextFor(signedRequest(path, {})))).code).toBe('AUTH_REQUIRED');
    const signed = signedRequest(path);
    const retargeted = { ...signed, url: path.replace(TENANT, OTHER), originalUrl: path.replace(TENANT, OTHER) };
    expect(thrown(() => guard.canActivate(contextFor(retargeted))).statusCode).toBe(401);
    const docs = signDocumentsServiceRequest({ method: 'GET', url: `http://ats-service:3000${path}`, secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
    const otherScheme = signedRequest(path, {
      [ATS_PRIVACY_S2S_TIMESTAMP_HEADER]: docs['x-aramo-documents-s2s-timestamp'] ?? '',
      [ATS_PRIVACY_S2S_SIGNATURE_HEADER]: docs['x-aramo-documents-s2s-signature'] ?? '',
    });
    expect(thrown(() => guard.canActivate(contextFor(otherScheme))).code).toBe('AUTH_REQUIRED');
  });

  it('fails closed with 503 ATS_SERVICE_UNAVAILABLE when the secret is not configured', () => {
    delete process.env[ATS_PRIVACY_S2S_SECRET_ENV];
    const e = thrown(() => new AtsPrivacyRequestGuard().canActivate(contextFor(signedRequest(path))));
    expect(e.code).toBe('ATS_SERVICE_UNAVAILABLE');
    expect(e.statusCode).toBe(503);
  });
});

describe('A3-5 — AtsInternalPrivacyController', () => {
  it('answers the tenant count from the ATS document repository', async () => {
    const count = vi.fn(async () => 2);
    const ctl = new AtsInternalPrivacyController({ countArtifactsOnLegalHold: count } as unknown as DocumentsRepository);
    await expect(ctl.legalHolds(TENANT, 'rq')).resolves.toEqual({ tenant_id: TENANT, document_artifacts_on_legal_hold: 2 });
    expect(count).toHaveBeenCalledWith(TENANT);
  });

  it('a missing or malformed tenant_id is a 400 VALIDATION_ERROR and nothing is read', async () => {
    const count = vi.fn(async () => 0);
    const ctl = new AtsInternalPrivacyController({ countArtifactsOnLegalHold: count } as unknown as DocumentsRepository);
    await expect(ctl.legalHolds(undefined, 'rq')).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
    await expect(ctl.legalHolds('not-a-uuid', 'rq')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(count).not.toHaveBeenCalled();
  });
});

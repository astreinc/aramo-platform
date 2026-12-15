import { Logger } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import {
  buildOrgAuditEventRequest,
  buildOrgTenantStatusRequest,
  buildOrgUserDisplayNameRequest,
  isOrgAuditEventResponseV1,
  isOrgTenantStatusV1,
  isOrgUserDisplayNameV1,
  orgS2sKey,
  type OrgAuditEventRequestV1,
  type OrgS2sProductCaller,
  type OrgTenantStatusV1,
} from '@aramo/org-connections';

import { DEFAULT_ORG_SERVICE_URL, ORG_SERVICE_URL_ENV } from './org-branding.client.js';

// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-9 / D-8 — the clients of
// org-service's user display name, tenant status and organization audit-event operations (the same
// contract family and transport as the A1-3 OrgBrandingHttpClient: ORG_SERVICE_URL, aramo-org-s2s-v2
// signed with the constructing service's own caller id and key — Phase 3 Amendment A2-1). No identity
// table is read or written by any caller.
//
//   - OrgUserDisplayNameHttpClient  the ATS (the sending recruiter's name in an RTR / offer) and Sign
//                                   (the Personal workspace label);
//   - OrgTenantStatusHttpClient     documents-service (tenant existence, kind, the write freeze);
//   - OrgAuditEventHttpClient       documents-service (its organization-visible template audit events).
//
// Fails CLOSED: an unconfigured secret, an unreachable org-service, a non-2xx other than a read's 404,
// or a malformed body ⇒ 503 ORG_SERVICE_UNAVAILABLE. A read's 404 ⇒ null (nothing on record — exactly
// what the identity read returned before).

const TIMEOUT_MS = 5_000;

export const ORG_USER_DISPLAY_NAME_READER = 'ORG_USER_DISPLAY_NAME_READER';
export const ORG_TENANT_STATUS_READER = 'ORG_TENANT_STATUS_READER';
export const ORG_AUDIT_EVENT_WRITER = 'ORG_AUDIT_EVENT_WRITER';

/** A user's display name as stored (null = no user on record, or no name). */
export interface OrgUserDisplayNameReader {
  displayName(user_id: string, requestId?: string): Promise<string | null>;
}

/** A tenant's kind and lifecycle as stored (null = no tenant on record). */
export interface OrgTenantStatusReader {
  read(tenant_id: string, requestId?: string): Promise<OrgTenantStatusV1 | null>;
}

/** Records an organization-visible audit event in the organization audit ledger (non-swallowing). */
export interface OrgAuditEventWriter {
  write(event: OrgAuditEventRequestV1, requestId?: string): Promise<void>;
}

export type OrgPostFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

function unavailable(reason: string, requestId: string): AramoError {
  return new AramoError('ORG_SERVICE_UNAVAILABLE', 'The organization details could not be read. Try again in a moment.', 503, {
    requestId,
    details: { reason },
  });
}

abstract class OrgClientBase {
  protected readonly logger = new Logger(this.constructor.name);

  constructor(
    protected readonly caller: OrgS2sProductCaller,
    protected readonly fetchFn: OrgPostFetch,
    protected readonly env: NodeJS.ProcessEnv,
  ) {}

  protected secret(requestId: string): string {
    const s = orgS2sKey(this.caller, this.env);
    if (s === undefined) throw unavailable('not_configured', requestId);
    return s;
  }

  protected baseUrl(): string {
    return this.env[ORG_SERVICE_URL_ENV] ?? DEFAULT_ORG_SERVICE_URL;
  }

  /** The body of a 2xx answer, null on 404; anything else fails closed. */
  protected async send(
    req: { url: string; method: string; headers: Record<string, string>; body?: string },
    requestId: string,
    what: string,
  ): Promise<unknown | null> {
    try {
      const res = await this.fetchFn(req.url, {
        method: req.method,
        headers: req.headers,
        ...(req.body !== undefined ? { body: req.body } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status === 404 && req.method === 'GET') return null;
      if (!res.ok) throw new Error(`status ${res.status}`);
      return await res.json();
    } catch (e) {
      this.logger.warn(`organization ${what} failed (fail closed): ${e instanceof Error ? e.message : 'error'}`);
      throw unavailable('org_unreachable', requestId);
    }
  }
}

export class OrgUserDisplayNameHttpClient extends OrgClientBase implements OrgUserDisplayNameReader {
  constructor(caller: OrgS2sProductCaller, fetchFn: OrgPostFetch = (url, init) => fetch(url, init), env: NodeJS.ProcessEnv = process.env) {
    super(caller, fetchFn, env);
  }

  async displayName(user_id: string, requestId = 'unknown'): Promise<string | null> {
    const req = buildOrgUserDisplayNameRequest({ baseUrl: this.baseUrl(), user_id, caller: this.caller, secret: this.secret(requestId), nowSec: Math.floor(Date.now() / 1000) });
    const body = await this.send(req, requestId, 'user display name read');
    if (body === null) return null;
    if (!isOrgUserDisplayNameV1(body) || body.user_id !== user_id) throw unavailable('org_malformed', requestId);
    return body.display_name;
  }
}

export class OrgTenantStatusHttpClient extends OrgClientBase implements OrgTenantStatusReader {
  constructor(caller: OrgS2sProductCaller, fetchFn: OrgPostFetch = (url, init) => fetch(url, init), env: NodeJS.ProcessEnv = process.env) {
    super(caller, fetchFn, env);
  }

  async read(tenant_id: string, requestId = 'unknown'): Promise<OrgTenantStatusV1 | null> {
    const req = buildOrgTenantStatusRequest({ baseUrl: this.baseUrl(), tenant_id, caller: this.caller, secret: this.secret(requestId), nowSec: Math.floor(Date.now() / 1000) });
    const body = await this.send(req, requestId, 'tenant status read');
    if (body === null) return null;
    if (!isOrgTenantStatusV1(body) || body.tenant_id !== tenant_id) throw unavailable('org_malformed', requestId);
    return body;
  }

  /** The TenantWriteFreezeInterceptor's lifecycle read (TenantLifecycleReader), answered by org-service. */
  async findLifecycleById(tenant_id: string, requestId?: string): Promise<{ id: string; status: string; is_active: boolean } | null> {
    const t = await this.read(tenant_id, requestId);
    return t === null ? null : { id: t.tenant_id, status: t.status, is_active: t.is_active };
  }
}

export class OrgAuditEventHttpClient extends OrgClientBase implements OrgAuditEventWriter {
  constructor(caller: OrgS2sProductCaller, fetchFn: OrgPostFetch = (url, init) => fetch(url, init), env: NodeJS.ProcessEnv = process.env) {
    super(caller, fetchFn, env);
  }

  async write(event: OrgAuditEventRequestV1, requestId = 'unknown'): Promise<void> {
    const req = buildOrgAuditEventRequest({ baseUrl: this.baseUrl(), event, caller: this.caller, secret: this.secret(requestId), nowSec: Math.floor(Date.now() / 1000) });
    const body = await this.send(req, requestId, 'audit event write');
    if (!isOrgAuditEventResponseV1(body)) throw unavailable('org_malformed', requestId);
  }
}

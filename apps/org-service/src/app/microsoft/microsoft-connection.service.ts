import { Inject, Injectable, Logger } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { IdentityAuditService, TenantRepository, type EventType } from '@aramo/identity';
import {
  ORG_INTEGRATIONS_SCOPE,
  type OrgMicrosoftConnectionV1,
  type OrgMicrosoftDisconnectResponseV1,
  type OrgMicrosoftRemoveSiteResponseV1,
  type OrgMicrosoftSiteSignInResponseV1,
  type OrgMicrosoftStatusResponseV1,
  type OrgMicrosoftTokenResponseV1,
} from '@aramo/org-connections';
import {
  ORG_MICROSOFT_CONNECTION_SELECT,
  OrgIntegrationPrismaService,
  toOrgMicrosoftConnectionV1,
  type OrgMicrosoftConnectionRow,
} from '@aramo/org-connections-store';
import { v7 as uuidv7 } from 'uuid';

import {
  ORG_HOME_RETURN_PATH,
  SIGN_SETTINGS_RETURN_PATH,
  orgMicrosoftConfigFromEnv,
  type OrgMicrosoftConfig,
} from './microsoft-config.js';
import { OrgMicrosoftGraphClient, OrgMicrosoftGraphError, OrgMicrosoftIdTokenError, pkceChallenge } from './microsoft-graph.client.js';
import {
  OrgMicrosoftOAuthStateService,
  OrgMicrosoftStateError,
  type OrgMicrosoftReturnTo,
  type OrgMicrosoftStateRow,
} from './microsoft-oauth-state.service.js';
import { OrgMicrosoftTokenCache } from './microsoft-token-cache.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-1 … R-4, R-8, R-9 — the organization's
// Microsoft 365 connection. org-service is the ONLY writer of org_integration.
//
// Rules enforced here (the controllers only authenticate):
//   - BUSINESS organizations only (identity.Tenant.kind); a PERSONAL tenant is refused (not_business).
//   - ORG_MICROSOFT_ENABLED=1 or every write and the token endpoint are refused 503 (not_available);
//     the status read still answers, with available:false.
//   - One Microsoft tenant per Aramo organization (ms_tenant_id UNIQUE → ms_tenant_already_connected).
//   - Connect (Amendment A1-1): (1) the Microsoft admin consent for the "Aramo" app (Sites.Selected);
//     (2) at its callback, a one-time delegated sign-in for the same admin (openid profile, PKCE,
//     nonce) whose validated ID token `tid` must equal the consent's tenant. CONNECTED only then;
//     a mismatch (tenant_mismatch) or a cancelled proof leaves the connection PENDING. Each step has
//     its own single-use state (CONSENT, CONSENT_PROOF). The ID token and code are dropped.
//   - A1-2: the FIRST transition to CONNECTED turns sign_enabled on; a reconnect after REVOKED keeps
//     the last saved value; ats_enabled stays false.
//   - Add a site: the admin signs in once (delegated Sites.FullControl.All, PKCE); on return Aramo
//     resolves the site, makes the per-site grant (role write, the "Aramo" app) and DROPS the
//     delegated token — never stored, never logged, never returned.
//   - Remove a site: revoked in Aramo at once; the same one-time sign-in removes the grant in
//     Microsoft too, or the admin follows `manual_removal`.
//   - Disconnect: REVOKED, the token cache entry dropped; Aramo cannot remove the Entra consent.
//   - App-only tokens (R-4) only for a CONNECTED connection with sign_enabled, cached in memory until
//     a minute before expiry.
// Every connect / grant / revoke / disconnect / product change is audited through IdentityAuditService
// (identity.org_microsoft.*). Organization events through an outbox are DEFERRED: org-service has no
// outbox yet (D-c events need their own drain), so nothing is published here.

/** The return contract of the callback (libs/org-admin-web microsoft-words.ts). */
export type OrgMicrosoftReturnOutcome = 'connected' | 'site_granted' | 'site_removed' | 'cancelled' | 'error';

export const MANUAL_SITE_REMOVAL =
  'Aramo no longer uses this SharePoint site. To remove the site permission in Microsoft yourself, a SharePoint administrator can delete the "Aramo" app permission on the site (Microsoft Graph: DELETE /sites/{site-id}/permissions/{permission-id}, or the SharePoint admin center).';
export const MANUAL_DISCONNECT =
  'Aramo has stopped using Microsoft 365. To remove Aramo completely, a Microsoft Entra administrator can delete the "Aramo" enterprise application in the Microsoft Entra admin center (Enterprise applications → Aramo → Properties → Delete).';

interface AuthLike {
  sub: string;
  tenant_id: string;
  scopes: readonly string[];
}

interface ConnectionRecord {
  id: string;
  tenant_id: string;
  ms_tenant_id: string | null;
  status: string;
  sign_enabled: boolean;
  consented_at?: Date | null;
}

interface SiteRecord {
  id: string;
  connection_id: string;
  site_id: string;
  site_url: string;
  display_name: string;
  permission_id: string | null;
  revoked_at: Date | null;
}

/** The org_integration queries the service uses (the generated client satisfies it; tests fake it). */
export interface OrgMicrosoftStore {
  microsoftConnection: {
    findUnique(args: { where: { tenant_id: string } | { ms_tenant_id: string }; select?: unknown }): Promise<unknown>;
    create(args: { data: Record<string, unknown> }): Promise<unknown>;
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<unknown>;
  };
  sharePointSite: {
    findUnique(args: { where: { connection_id_site_id: { connection_id: string; site_id: string } } }): Promise<unknown>;
    upsert(args: { where: { connection_id_site_id: { connection_id: string; site_id: string } }; create: Record<string, unknown>; update: Record<string, unknown> }): Promise<unknown>;
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<unknown>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
  };
}

/** The identity reads the service needs (TenantRepository satisfies it). */
export interface OrgMicrosoftTenantReader {
  findSubdomainState(id: string): Promise<{ slug: string | null; kind: string; allowed_domain: string | null } | null>;
}

/** The audit seam (IdentityAuditService satisfies it). */
export interface OrgMicrosoftAuditWriter {
  writeEvent(params: { event_type: EventType; actor_type: 'user' | 'system' | 'provider'; actor_id: string; tenant_id: string; subject_id: string; payload: Record<string, unknown> }): Promise<void>;
}

const SITE_ID_RE = /^[A-Za-z0-9.,_-]{1,400}$/;

function err(code: 'ORG_MICROSOFT_NOT_AVAILABLE' | 'ORG_MICROSOFT_CONFLICT' | 'INSUFFICIENT_PERMISSIONS' | 'VALIDATION_ERROR' | 'NOT_FOUND' | 'ORG_SERVICE_UNAVAILABLE', status: number, message: string, requestId: string, reason: string): AramoError {
  return new AramoError(code, message, status, { requestId, details: { reason } });
}

/** Parses a pasted SharePoint site URL → { host, path, url } or null. Only https *.sharepoint.com. */
export function parseSharePointSiteUrl(raw: unknown): { host: string; path: string; url: string } | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 2000) return null;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.port !== '') return null;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.sharepoint\.com$/.test(host)) return null;
  // Keep the site path (/sites/<name> or /teams/<name>); drop library / page parts after it.
  const segs = decodeURIComponent(u.pathname).split('/').filter((s) => s.length > 0);
  let path = '';
  if (segs.length >= 2 && (segs[0] === 'sites' || segs[0] === 'teams')) path = `/${segs[0]}/${segs[1]}`;
  return { host, path, url: `https://${host}${path}` };
}

@Injectable()
export class OrgMicrosoftConnectionService {
  private readonly logger = new Logger(OrgMicrosoftConnectionService.name);

  constructor(
    @Inject(OrgIntegrationPrismaService) private readonly db: OrgMicrosoftStore,
    @Inject(TenantRepository) private readonly tenants: OrgMicrosoftTenantReader,
    @Inject(IdentityAuditService) private readonly audit: OrgMicrosoftAuditWriter,
    private readonly graph: OrgMicrosoftGraphClient,
    private readonly states: OrgMicrosoftOAuthStateService,
    private readonly cache: OrgMicrosoftTokenCache,
  ) {}

  private config(): OrgMicrosoftConfig {
    return orgMicrosoftConfigFromEnv();
  }

  // ── guards shared by the routes ──

  private async requireBusiness(tenantId: string, requestId: string): Promise<{ slug: string | null }> {
    const t = await this.tenants.findSubdomainState(tenantId);
    if (t === null || t.kind !== 'BUSINESS') {
      throw err('INSUFFICIENT_PERMISSIONS', 403, 'Microsoft 365 is available to business organizations only.', requestId, 'not_business');
    }
    return { slug: t.slug };
  }

  private requireEnabled(requestId: string): OrgMicrosoftConfig {
    const c = this.config();
    if (!c.enabled) throw err('ORG_MICROSOFT_NOT_AVAILABLE', 503, 'Microsoft 365 is not available yet.', requestId, 'not_available');
    if (c.clientId.length === 0) throw err('ORG_SERVICE_UNAVAILABLE', 503, 'Microsoft 365 is not configured.', requestId, 'not_configured');
    return c;
  }

  private async findConnection(tenantId: string): Promise<ConnectionRecord | null> {
    return (await this.db.microsoftConnection.findUnique({ where: { tenant_id: tenantId } })) as ConnectionRecord | null;
  }

  private async requireConnected(tenantId: string, requestId: string): Promise<ConnectionRecord & { ms_tenant_id: string }> {
    const c = await this.findConnection(tenantId);
    if (c === null || c.status !== 'CONNECTED' || c.ms_tenant_id === null) {
      throw err('ORG_MICROSOFT_CONFLICT', 409, 'Microsoft 365 is not connected.', requestId, 'not_connected');
    }
    return c as ConnectionRecord & { ms_tenant_id: string };
  }

  /** Where the browser returns after Microsoft: the page the request came from, validated. */
  returnToFor(originHost: string | undefined, slug: string | null): OrgMicrosoftReturnTo {
    const c = this.config();
    const host = (originHost ?? '').toLowerCase().replace(/:\d+$/, '');
    if (host === c.signHost) return 'sign';
    if (slug !== null && host === `${slug}.${c.rootDomain}`) return 'org';
    return 'sign';
  }

  async returnUrl(tenantId: string | null, returnTo: OrgMicrosoftReturnTo | null, outcome: OrgMicrosoftReturnOutcome, reason: string | null): Promise<string> {
    const c = this.config();
    let base = `${c.publicBaseUrl}${SIGN_SETTINGS_RETURN_PATH}`;
    if (returnTo === 'org' && tenantId !== null) {
      const t = await this.tenants.findSubdomainState(tenantId).catch(() => null);
      if (t !== null && t.slug !== null && /^[a-z0-9-]{1,63}$/.test(t.slug)) base = `https://${t.slug}.${c.rootDomain}${ORG_HOME_RETURN_PATH}`;
    }
    const q = new URLSearchParams({ microsoft: outcome });
    if (reason !== null) q.set('reason', reason);
    return `${base}?${q.toString()}`;
  }

  // ── GET /v1/org/microsoft ──

  async status(auth: AuthLike, requestId: string): Promise<OrgMicrosoftStatusResponseV1> {
    await this.requireBusiness(auth.tenant_id, requestId);
    const row = (await this.db.microsoftConnection.findUnique({ where: { tenant_id: auth.tenant_id }, select: ORG_MICROSOFT_CONNECTION_SELECT })) as OrgMicrosoftConnectionRow | null;
    return {
      available: this.config().enabled,
      can_manage: auth.scopes.includes(ORG_INTEGRATIONS_SCOPE),
      connection: row === null ? null : toOrgMicrosoftConnectionV1(row),
    };
  }

  // ── POST /v1/org/microsoft/connect ──

  async connect(auth: AuthLike, originHost: string | undefined, requestId: string): Promise<{ consent_url: string }> {
    this.requireEnabled(requestId);
    const { slug } = await this.requireBusiness(auth.tenant_id, requestId);
    const existing = await this.findConnection(auth.tenant_id);
    if (existing !== null && existing.status === 'CONNECTED') {
      throw err('ORG_MICROSOFT_CONFLICT', 409, 'Microsoft 365 is already connected.', requestId, 'already_connected');
    }
    if (existing === null) {
      try {
        await this.db.microsoftConnection.create({ data: { id: uuidv7(), tenant_id: auth.tenant_id, status: 'PENDING', app: 'aramo' } });
      } catch (e) {
        if ((e as { code?: string }).code !== 'P2002') throw e; // a concurrent connect created it
      }
    }
    const { state } = await this.states.create({ tenant_id: auth.tenant_id, user_id: auth.sub, kind: 'CONSENT', return_to: this.returnToFor(originHost, slug), pkce: false });
    return { consent_url: this.graph.adminConsentUrl(state) };
  }

  // ── PATCH /v1/org/microsoft/products ──

  async setProducts(auth: AuthLike, body: unknown, requestId: string): Promise<OrgMicrosoftStatusResponseV1> {
    this.requireEnabled(requestId);
    await this.requireBusiness(auth.tenant_id, requestId);
    const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    const extra = Object.keys(b).filter((k) => k !== 'sign_enabled');
    if (typeof b['sign_enabled'] !== 'boolean' || extra.length > 0) {
      throw new AramoError('VALIDATION_ERROR', 'sign_enabled (true or false) is the only field.', 400, { requestId, details: { reason: 'invalid_body', field: 'sign_enabled' } });
    }
    const conn = await this.requireConnected(auth.tenant_id, requestId);
    const next = b['sign_enabled'];
    if (conn.sign_enabled !== next) {
      await this.db.microsoftConnection.update({ where: { id: conn.id }, data: { sign_enabled: next } });
      if (!next) this.cache.invalidate(auth.tenant_id);
      await this.writeAudit('identity.org_microsoft.products_updated', auth.sub, auth.tenant_id, auth.tenant_id, { sign_enabled: next, changed: ['sign_enabled'] });
    }
    return this.status(auth, requestId);
  }

  // ── POST /v1/org/microsoft/sites ──

  async addSite(auth: AuthLike, body: unknown, originHost: string | undefined, requestId: string): Promise<OrgMicrosoftSiteSignInResponseV1> {
    this.requireEnabled(requestId);
    const { slug } = await this.requireBusiness(auth.tenant_id, requestId);
    const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    const parsed = parseSharePointSiteUrl(b['site_url']);
    if (parsed === null || Object.keys(b).some((k) => k !== 'site_url')) {
      throw new AramoError('VALIDATION_ERROR', 'Paste the address of a SharePoint site (https://<name>.sharepoint.com/sites/<site>).', 400, { requestId, details: { reason: 'site_not_found', field: 'site_url' } });
    }
    const conn = await this.requireConnected(auth.tenant_id, requestId);
    const { state, code_verifier } = await this.states.create({
      tenant_id: auth.tenant_id,
      user_id: auth.sub,
      kind: 'SITE_GRANT',
      return_to: this.returnToFor(originHost, slug),
      site_url: parsed.url,
      pkce: true,
    });
    const display = parsed.path === '' ? parsed.host : (parsed.path.split('/').pop() ?? parsed.host);
    return {
      sign_in_url: this.graph.delegatedSignInUrl(conn.ms_tenant_id, state, pkceChallenge(code_verifier ?? '')),
      // The site is resolved with the admin's one-time sign-in, before the grant (see the callback):
      // the app itself (Sites.Selected) cannot read a site that is not granted yet, so site_id is
      // empty until then.
      site: { site_id: '', site_url: parsed.url, display_name: display },
    };
  }

  // ── DELETE /v1/org/microsoft/sites/:site_id ──

  async removeSite(auth: AuthLike, siteId: string, originHost: string | undefined, requestId: string): Promise<OrgMicrosoftRemoveSiteResponseV1> {
    this.requireEnabled(requestId);
    const { slug } = await this.requireBusiness(auth.tenant_id, requestId);
    if (typeof siteId !== 'string' || !SITE_ID_RE.test(siteId)) {
      throw new AramoError('VALIDATION_ERROR', 'site_id is not a SharePoint site id.', 400, { requestId, details: { reason: 'site_not_found', field: 'site_id' } });
    }
    const conn = await this.requireConnected(auth.tenant_id, requestId);
    const site = (await this.db.sharePointSite.findUnique({ where: { connection_id_site_id: { connection_id: conn.id, site_id: siteId } } })) as SiteRecord | null;
    if (site === null || site.revoked_at !== null) {
      throw new AramoError('NOT_FOUND', 'That SharePoint site is not granted.', 404, { requestId, details: { reason: 'site_not_found' } });
    }
    await this.db.sharePointSite.update({ where: { id: site.id }, data: { revoked_at: new Date() } });
    await this.writeAudit('identity.org_microsoft.site_revoked', auth.sub, auth.tenant_id, site.site_id, { site_id: site.site_id, site_url: site.site_url, removed_in_microsoft: false });
    const { state, code_verifier } = await this.states.create({
      tenant_id: auth.tenant_id,
      user_id: auth.sub,
      kind: 'SITE_REMOVE',
      return_to: this.returnToFor(originHost, slug),
      site_url: site.site_url,
      site_id: site.site_id,
      site_display_name: site.display_name,
      pkce: true,
    });
    return {
      revoked: true,
      sign_in_url: this.graph.delegatedSignInUrl(conn.ms_tenant_id, state, pkceChallenge(code_verifier ?? '')),
      manual_removal: MANUAL_SITE_REMOVAL,
    };
  }

  // ── POST /v1/org/microsoft/disconnect ──

  async disconnect(auth: AuthLike, requestId: string): Promise<OrgMicrosoftDisconnectResponseV1> {
    this.requireEnabled(requestId);
    await this.requireBusiness(auth.tenant_id, requestId);
    const conn = await this.requireConnected(auth.tenant_id, requestId);
    await this.db.microsoftConnection.update({ where: { id: conn.id }, data: { status: 'REVOKED' } });
    this.cache.invalidate(auth.tenant_id);
    await this.writeAudit('identity.org_microsoft.disconnected', auth.sub, auth.tenant_id, auth.tenant_id, { ms_tenant_id: conn.ms_tenant_id });
    return { status: 'REVOKED', manual_removal: MANUAL_DISCONNECT };
  }

  // ── GET /v1/org/microsoft/callback (consent and site grant / removal) ──

  /** Completes the round trip named by the state and returns the panel URL to redirect to. Never throws. */
  async completeCallback(query: Record<string, unknown>): Promise<string> {
    const q = (k: string): string | undefined => (typeof query[k] === 'string' ? (query[k] as string) : undefined);
    let consumed: { row: OrgMicrosoftStateRow; code_verifier: string | null };
    try {
      consumed = await this.states.consume(q('state'));
    } catch (e) {
      if (e instanceof OrgMicrosoftStateError) return this.returnUrl(e.tenantId, e.returnTo, 'error', e.reason);
      this.logger.warn(`callback state read failed: ${e instanceof Error ? e.name : 'error'}`);
      return this.returnUrl(null, null, 'error', 'state_invalid');
    }
    const { row } = consumed;
    const returnTo: OrgMicrosoftReturnTo = row.return_to === 'org' ? 'org' : 'sign';
    const done = (outcome: OrgMicrosoftReturnOutcome, reason: string | null): Promise<string> => this.returnUrl(row.tenant_id, returnTo, outcome, reason);
    try {
      const tenant = await this.tenants.findSubdomainState(row.tenant_id);
      if (tenant === null || tenant.kind !== 'BUSINESS') return done('error', 'not_business');
      const c = this.config();
      if (!c.enabled || c.clientId.length === 0) return done('error', 'not_available');
      if (q('error') !== undefined) return done(q('error') === 'access_denied' ? 'cancelled' : 'error', 'consent_denied');
      if (row.kind === 'CONSENT') {
        const next = await this.completeConsent(row, q('admin_consent'), q('tenant'));
        return typeof next === 'string' ? next : done(...next);
      }
      if (row.kind === 'CONSENT_PROOF') return done(...(await this.completeProof(row, q('code'), consumed.code_verifier)));
      if (row.kind === 'SITE_GRANT' || row.kind === 'SITE_REMOVE') return done(...(await this.completeSite(row, q('code'), consumed.code_verifier)));
      return done('error', 'state_invalid');
    } catch (e) {
      this.logger.warn(`callback failed: ${e instanceof Error ? e.name : 'error'}`);
      return done('error', row.kind === 'CONSENT' ? 'consent_denied' : 'grant_failed');
    }
  }

  /** Step 1 (consent) done → returns the proof sign-in URL (A1-1), or a refusal. Nothing is connected yet. */
  private async completeConsent(row: OrgMicrosoftStateRow, adminConsent: string | undefined, msTenant: string | undefined): Promise<string | [OrgMicrosoftReturnOutcome, string | null]> {
    if (adminConsent?.toLowerCase() !== 'true' || msTenant === undefined || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(msTenant)) {
      return ['error', 'consent_denied'];
    }
    const msTenantId = msTenant.toLowerCase();
    const holder = (await this.db.microsoftConnection.findUnique({ where: { ms_tenant_id: msTenantId } })) as ConnectionRecord | null;
    if (holder !== null && holder.tenant_id !== row.tenant_id) return ['error', 'ms_tenant_already_connected'];
    const { state, code_verifier, nonce } = await this.states.create({
      tenant_id: row.tenant_id,
      user_id: row.user_id,
      kind: 'CONSENT_PROOF',
      return_to: row.return_to === 'org' ? 'org' : 'sign',
      consent_ms_tenant_id: msTenantId,
      pkce: true,
    });
    // login_hint is not sent: org-service does not hold the admin's Microsoft sign-in name.
    return this.graph.proofSignInUrl(msTenantId, state, pkceChallenge(code_verifier ?? ''), nonce ?? '');
  }

  /** Step 2 (proof of tenant, A1-1): the ID token's tid must equal the consent's tenant. */
  private async completeProof(row: OrgMicrosoftStateRow, code: string | undefined, verifier: string | null): Promise<[OrgMicrosoftReturnOutcome, string | null]> {
    const consentTenant = row.consent_ms_tenant_id ?? null;
    const nonceDigest = row.nonce_digest ?? null;
    if (code === undefined || code.length === 0 || code.length > 4096 || verifier === null || consentTenant === null || nonceDigest === null) return ['error', 'state_invalid'];
    let idToken: string | null = null;
    try {
      try {
        idToken = await this.graph.redeemProofCode(consentTenant, code, verifier);
      } catch {
        return ['error', 'consent_denied'];
      }
      let tid: string;
      try {
        ({ tid } = await this.graph.verifyIdToken(idToken, consentTenant, nonceDigest));
      } catch (e) {
        const reason = e instanceof OrgMicrosoftIdTokenError ? e.reason : 'malformed';
        this.logger.warn(`consent proof refused: id token ${reason}`);
        return ['error', reason === 'nonce' ? 'state_invalid' : 'consent_denied'];
      }
      if (tid !== consentTenant.toLowerCase()) return ['error', 'tenant_mismatch'];
      return await this.connectTenant(row, consentTenant.toLowerCase());
    } finally {
      // A1-1 — the ID token and the code are used for this proof only: never stored, never logged.
      idToken = null;
    }
  }

  /** Records the proven Microsoft tenant and sets CONNECTED (A1-2: Sign on at the first connect). */
  private async connectTenant(row: OrgMicrosoftStateRow, msTenantId: string): Promise<[OrgMicrosoftReturnOutcome, string | null]> {
    const holder = (await this.db.microsoftConnection.findUnique({ where: { ms_tenant_id: msTenantId } })) as ConnectionRecord | null;
    if (holder !== null && holder.tenant_id !== row.tenant_id) return ['error', 'ms_tenant_already_connected'];
    let conn = await this.findConnection(row.tenant_id);
    const now = new Date();
    try {
      if (conn === null) {
        await this.db.microsoftConnection.create({ data: { id: uuidv7(), tenant_id: row.tenant_id, status: 'CONNECTED', app: 'aramo', ms_tenant_id: msTenantId, consented_by: row.user_id, consented_at: now, sign_enabled: true, ats_enabled: false } });
        conn = await this.findConnection(row.tenant_id);
      } else {
        if (conn.ms_tenant_id !== null && conn.ms_tenant_id !== msTenantId) {
          // A different Microsoft tenant: the old tenant's site grants are not this tenant's.
          await this.db.sharePointSite.updateMany({ where: { connection_id: conn.id, revoked_at: null }, data: { revoked_at: now } });
        }
        // A1-2 — never connected before (no consented_at) ⇒ Sign on; a reconnect keeps the saved value.
        const firstConnect = conn.consented_at === null || conn.consented_at === undefined;
        await this.db.microsoftConnection.update({
          where: { id: conn.id },
          data: { status: 'CONNECTED', ms_tenant_id: msTenantId, consented_by: row.user_id, consented_at: now, ...(firstConnect ? { sign_enabled: true } : {}) },
        });
      }
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') return ['error', 'ms_tenant_already_connected'];
      throw e;
    }
    this.cache.invalidate(row.tenant_id);
    await this.writeAudit('identity.org_microsoft.connected', row.user_id, row.tenant_id, row.tenant_id, { ms_tenant_id: msTenantId, app: 'aramo' });
    return ['connected', null];
  }

  private async completeSite(row: OrgMicrosoftStateRow, code: string | undefined, verifier: string | null): Promise<[OrgMicrosoftReturnOutcome, string | null]> {
    if (code === undefined || code.length === 0 || code.length > 4096 || verifier === null) return ['error', 'state_invalid'];
    const conn = await this.findConnection(row.tenant_id);
    if (conn === null || conn.status !== 'CONNECTED' || conn.ms_tenant_id === null) return ['error', 'not_connected'];
    const removing = row.kind === 'SITE_REMOVE';
    let delegated: { access_token: string; tid: string | null } | null = null;
    try {
      try {
        delegated = await this.graph.redeemDelegatedCode(conn.ms_tenant_id, code, verifier);
      } catch {
        return ['error', 'grant_failed'];
      }
      if (delegated.tid === null || delegated.tid.toLowerCase() !== conn.ms_tenant_id.toLowerCase()) return ['error', 'tenant_mismatch'];
      if (removing) return await this.removeGrant(row, conn, delegated.access_token);
      return await this.makeGrant(row, conn, delegated.access_token);
    } finally {
      // R-3 — the delegated token is used for this one grant and dropped: never stored, never logged.
      delegated = null;
    }
  }

  private async makeGrant(row: OrgMicrosoftStateRow, conn: ConnectionRecord, token: string): Promise<[OrgMicrosoftReturnOutcome, string | null]> {
    const parsed = parseSharePointSiteUrl(row.site_url);
    if (parsed === null) return ['error', 'site_not_found'];
    let site;
    try {
      site = await this.graph.resolveSite(token, parsed.host, parsed.path);
    } catch (e) {
      if (e instanceof OrgMicrosoftGraphError && e.status === 404) return ['error', 'site_not_found'];
      if (e instanceof OrgMicrosoftGraphError && (e.status === 401 || e.status === 403)) return ['error', 'site_not_in_tenant'];
      return ['error', 'grant_failed'];
    }
    let permissionId: string | null;
    try {
      permissionId = await this.graph.grantSite(token, site.site_id);
    } catch {
      return ['error', 'grant_failed'];
    }
    const now = new Date();
    const fields = { site_url: site.site_url, display_name: site.display_name, granted_role: 'write', permission_id: permissionId, granted_by: row.user_id, granted_at: now, revoked_at: null };
    await this.db.sharePointSite.upsert({
      where: { connection_id_site_id: { connection_id: conn.id, site_id: site.site_id } },
      create: { id: uuidv7(), connection_id: conn.id, site_id: site.site_id, ...fields },
      update: fields,
    });
    await this.writeAudit('identity.org_microsoft.site_granted', row.user_id, row.tenant_id, site.site_id, { site_id: site.site_id, site_url: site.site_url, display_name: site.display_name, role: 'write' });
    return ['site_granted', null];
  }

  private async removeGrant(row: OrgMicrosoftStateRow, conn: ConnectionRecord, token: string): Promise<[OrgMicrosoftReturnOutcome, string | null]> {
    if (row.site_id === null) return ['error', 'site_not_found'];
    const site = (await this.db.sharePointSite.findUnique({ where: { connection_id_site_id: { connection_id: conn.id, site_id: row.site_id } } })) as SiteRecord | null;
    try {
      await this.graph.removeSiteGrant(token, row.site_id, site?.permission_id ?? null);
    } catch (e) {
      if (e instanceof OrgMicrosoftGraphError && (e.status === 401 || e.status === 403)) return ['error', 'site_not_in_tenant'];
      return ['error', 'grant_failed'];
    }
    if (site !== null) await this.db.sharePointSite.update({ where: { id: site.id }, data: { permission_id: null, revoked_at: site.revoked_at ?? new Date() } });
    await this.writeAudit('identity.org_microsoft.site_revoked', row.user_id, row.tenant_id, row.site_id, { site_id: row.site_id, site_url: row.site_url, removed_in_microsoft: true });
    return ['site_removed', null];
  }

  // ── POST /internal/org/microsoft/token (R-4) ──

  // ── GET /internal/org/microsoft/connection (Amendment A2-2, caller sign) ──

  /**
   * The organization's connection as OrgMicrosoftConnectionV1, for a product (Sign) over the signed
   * internal route — the read sign-service used to make in-process over org_integration. Not gated
   * by ORG_MICROSOFT_ENABLED (the port never was); 404 not_connected when the tenant has no row.
   */
  async connectionForProduct(tenantId: string, requestId: string): Promise<OrgMicrosoftConnectionV1> {
    const row = (await this.db.microsoftConnection.findUnique({ where: { tenant_id: tenantId }, select: ORG_MICROSOFT_CONNECTION_SELECT })) as OrgMicrosoftConnectionRow | null;
    if (row === null) throw err('NOT_FOUND', 404, 'Microsoft 365 is not connected for this organization.', requestId, 'not_connected');
    return toOrgMicrosoftConnectionV1(row);
  }

  async mintToken(tenantId: string, requestId: string): Promise<OrgMicrosoftTokenResponseV1> {
    this.requireEnabled(requestId);
    const conn = await this.findConnection(tenantId);
    if (conn === null || conn.status !== 'CONNECTED' || conn.ms_tenant_id === null) {
      throw err('ORG_MICROSOFT_CONFLICT', 409, 'Microsoft 365 is not connected for this organization.', requestId, 'not_connected');
    }
    if (!conn.sign_enabled) {
      throw err('ORG_MICROSOFT_CONFLICT', 409, 'Aramo Sign may not use this Microsoft 365 connection.', requestId, 'product_not_enabled');
    }
    const cached = this.cache.get(tenantId, conn.ms_tenant_id);
    if (cached !== null) return { access_token: cached.access_token, expires_at: new Date(cached.expires_at_ms).toISOString() };
    let minted;
    try {
      minted = await this.graph.appToken(conn.ms_tenant_id);
    } catch (e) {
      this.logger.warn(`app token failed: ${e instanceof Error ? e.message : 'error'}`);
      throw err('ORG_SERVICE_UNAVAILABLE', 503, 'Microsoft did not issue a token. Try again in a moment.', requestId, 'microsoft_unreachable');
    }
    const expiresAtMs = Date.now() + minted.expires_in * 1000;
    this.cache.set(tenantId, conn.ms_tenant_id, minted.access_token, expiresAtMs);
    return { access_token: minted.access_token, expires_at: new Date(expiresAtMs).toISOString() };
  }

  private async writeAudit(event_type: EventType, actor: string, tenantId: string, subject: string, payload: Record<string, unknown>): Promise<void> {
    await this.audit.writeEvent({ event_type, actor_type: 'user', actor_id: actor, tenant_id: tenantId, subject_id: subject, payload });
  }
}

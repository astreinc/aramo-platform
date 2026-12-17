import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import type { AuthContextType } from '@aramo/auth';
import { ESIGN_SCOPE } from '@aramo/identity-contracts';
import { ORG_MICROSOFT_READER_V1, type OrgMicrosoftConnectionV1, type OrgMicrosoftReaderV1, type OrgSharePointSiteV1 } from '@aramo/org-connections';
import {
  MAX_SHAREPOINT_FILING_ATTEMPTS,
  SignSharePointRepository,
  backoffMs,
  type SharePointFilingJobRow,
  type SharePointFilingRow,
  type SharePointFilingStatus,
} from '@aramo/sign';
import {
  MAX_PDF_BYTES,
  MAX_WORD_BYTES,
  SHAREPOINT_FEATURE_KEY,
  normalizeSharePointFolderPath,
  sharePointFilingSegments,
  signedCopyName,
  titleFromFilename,
  type SharePointCopyView,
  type SharePointLibraryView,
} from '@aramo/sign-client';
import { CloudProviderError, extensionOf, listSiteLibraries, sharePointLibraryClient, type CloudItem, type FetchLike, type SharePointLibrary } from '@aramo/sign-cloud-storage';
import { FEATURE_PREVIEW } from '@aramo/commerce-contracts';

import { cloudPreviewUsers } from '../cloud-storage/cloud-storage.config.js';
import { SIGN_PLAN_FEATURE_READER, type SignPlanFeatureReader } from '../custom-roles/sign-custom-roles.gate.js';
import { SenderContextService } from '../sender/sender-context.service.js';
import { SenderEnvelopeService } from '../sender/sender-envelope.service.js';
import { SignFeatureGate } from '../sign-feature.gate.js';
import { WORD_CONVERSION_PORT, type WordConversionPort } from '../word-conversion/word-conversion.port.js';

import { OrgMicrosoftTokenClient, OrgMicrosoftTokenError } from './org-microsoft-token.client.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-7 / R-8 / R-9 — SharePoint in Sign.
//
//   configure  A Sign admin chooses ONE filing library: a granted SharePoint site (read from the
//              organization's connection through OrgMicrosoftReaderV1, granted sites only) → one of
//              its document libraries (Graph, app-only) → an optional folder.
//   file       When an agreement of the organization completes, SignSharePointFilingWorker files
//              each signed PDF into <folder>/<year>/<month>, named by the A6 rule (signedCopyName).
//              A recorded item in the same folder is REPLACED (A6 R-4), never duplicated.
//   pick       The Sign cloud pickers add SharePoint as a source: the organization's granted
//              libraries only, never anyone's personal OneDrive. The import goes through the SAME
//              upload as a file from the device (SenderEnvelopeService.upload: sanitisation, size,
//              Word conversion), exactly as the A3 cloud import.
//   show       GET …/envelopes/:id/sharepoint-copy: "Filed in SharePoint · Open" (sender's view).
//
// Every use needs ALL of: a BUSINESS organization (R-9), the plan key sign.cloud_sharepoint (R-8:
// AVAILABLE and in the organization's plan, or in preview for a user listed in
// SIGN_CLOUD_PREVIEW_USERS), and the organization's Microsoft 365 connection CONNECTED with Sign
// turned on. Graph is reached only with an app-only token from org-service (R-4); Sign holds no
// Microsoft credential.

export const SHAREPOINT_FETCH = 'SHAREPOINT_FETCH';
export const SHAREPOINT_ENV = 'SHAREPOINT_ENV';

const MAX_ID = 512;
const MAX_QUERY = 100;
const MAX_CURSOR = 4096;
const LIBRARY_CACHE_MS = 5 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SharePointSiteView {
  site_id: string;
  site_url: string;
  display_name: string;
}

/** GET …/sharepoint/filing — Sign Settings → SharePoint filing. */
export interface SharePointFilingView {
  /** The plan key allows SharePoint for this organization (and this viewer, in preview). */
  available: boolean;
  /** The viewer may change the setting (Sign admin: sign:settings:manage). */
  can_manage: boolean;
  /** The organization's Microsoft 365 connection is CONNECTED with Sign turned on. */
  connected: boolean;
  /** The granted SharePoint sites (never a revoked one). */
  sites: SharePointSiteView[];
  filing: {
    enabled: boolean;
    site_id: string;
    site_name: string;
    drive_id: string;
    drive_name: string;
    folder_path: string;
    configured_at: string;
    /** The chosen site is no longer granted: nothing is filed until another library is chosen. */
    site_granted: boolean;
  } | null;
}

/** GET …/sharepoint/sources — the picker's SharePoint libraries. */
export interface SharePointSourcesView {
  available: boolean;
  libraries: SharePointLibraryView[];
}

export interface SharePointFilingOutcome {
  status: SharePointFilingStatus;
  reason: string | null;
  attempts: number;
  next_attempt_at: Date;
}

function refusal(code: 'INVALID_REQUEST' | 'VALIDATION_ERROR' | 'NOT_FOUND' | 'INSUFFICIENT_PERMISSIONS', status: number, message: string, reason: string, requestId: string, extra: Record<string, unknown> = {}): AramoError {
  return new AramoError(code, message, status, { requestId, details: { reason, ...extra } });
}

function grantedSites(c: OrgMicrosoftConnectionV1 | null): OrgSharePointSiteV1[] {
  if (c === null || c.status !== 'CONNECTED' || !c.sign_enabled) return [];
  return c.sites.filter((s) => s.granted && s.revoked_at === null);
}

function signConnected(c: OrgMicrosoftConnectionV1 | null): boolean {
  return c !== null && c.status === 'CONNECTED' && c.sign_enabled;
}

@Injectable()
export class SignSharePointService {
  private readonly log = new Logger('SignSharePoint');
  private readonly fetchFn: FetchLike;
  private readonly env: NodeJS.ProcessEnv;
  private readonly libraryCache = new Map<string, { libraries: SharePointLibrary[]; until: number }>();

  constructor(
    private readonly repo: SignSharePointRepository,
    private readonly envelopes: SenderEnvelopeService,
    private readonly context: SenderContextService,
    private readonly tokens: OrgMicrosoftTokenClient,
    @Optional() private readonly features?: SignFeatureGate,
    @Optional() @Inject(SIGN_PLAN_FEATURE_READER) private readonly plans?: SignPlanFeatureReader,
    @Optional() @Inject(ORG_MICROSOFT_READER_V1) private readonly reader?: OrgMicrosoftReaderV1,
    @Optional() @Inject(WORD_CONVERSION_PORT) private readonly wordConversion?: WordConversionPort,
    @Optional() @Inject(SHAREPOINT_FETCH) fetchFn?: FetchLike,
    @Optional() @Inject(SHAREPOINT_ENV) env?: NodeJS.ProcessEnv,
  ) {
    this.fetchFn = fetchFn ?? ((url, init) => fetch(url, init));
    this.env = env ?? process.env;
  }

  // ── the rule (R-8, R-9) ──

  /**
   * The plan key: AVAILABLE and included in the organization's plan (read live, fails closed), or
   * in preview for a user listed in SIGN_CLOUD_PREVIEW_USERS (the A1 rule; null user = no preview).
   */
  async planAllows(tenant_id: string, user_id: string | null): Promise<boolean> {
    const gate = this.features ?? new SignFeatureGate();
    if (gate.isAvailable(SHAREPOINT_FEATURE_KEY)) {
      try {
        return this.plans !== undefined && (await this.plans.planFeatureEnabled(tenant_id, SHAREPOINT_FEATURE_KEY));
      } catch {
        return false;
      }
    }
    return FEATURE_PREVIEW[SHAREPOINT_FEATURE_KEY] === true && user_id !== null && cloudPreviewUsers(this.env).users.has(user_id.toLowerCase());
  }

  private async business(tenant_id: string, requestId: string): Promise<boolean> {
    return (await this.context.tenantKind(tenant_id, requestId)) === 'BUSINESS';
  }

  private async connection(tenant_id: string): Promise<OrgMicrosoftConnectionV1 | null> {
    if (this.reader === undefined) return null;
    return this.reader.connection(tenant_id);
  }

  /** Business + plan key, or throw (403). */
  private async assertUsable(auth: AuthContextType, requestId: string): Promise<void> {
    if (!(await this.business(auth.tenant_id, requestId))) {
      throw refusal('INSUFFICIENT_PERMISSIONS', 403, 'SharePoint is available for organizations only', 'sharepoint_business_only', requestId);
    }
    if (!(await this.planAllows(auth.tenant_id, auth.sub))) {
      throw new AramoError('ESIGN_FEATURE_NOT_AVAILABLE', 'This feature is not available in Aramo Sign yet', 403, { requestId, details: { feature_key: SHAREPOINT_FEATURE_KEY } });
    }
  }

  /** Usable + connected for Sign + the site granted; returns the site. */
  private async grantedSite(auth: AuthContextType, site_id: unknown, requestId: string): Promise<OrgSharePointSiteV1> {
    await this.assertUsable(auth, requestId);
    if (typeof site_id !== 'string' || site_id.length === 0 || site_id.length > MAX_ID) {
      throw refusal('VALIDATION_ERROR', 400, 'site_id is required', 'invalid_site_id', requestId, { field: 'site_id' });
    }
    const conn = await this.connection(auth.tenant_id);
    if (!signConnected(conn)) throw refusal('INVALID_REQUEST', 409, 'Microsoft 365 is not connected for Sign', 'sharepoint_not_connected', requestId);
    const site = grantedSites(conn).find((s) => s.site_id === site_id);
    if (site === undefined) throw refusal('NOT_FOUND', 404, 'That SharePoint site is not available to Aramo', 'sharepoint_site_not_granted', requestId);
    return site;
  }

  // ── Graph (app-only, through org-service) ──

  private async token(tenant_id: string, requestId: string): Promise<string> {
    try {
      return await this.tokens.token(tenant_id);
    } catch (e) {
      if (e instanceof OrgMicrosoftTokenError && e.reason !== 'unavailable') {
        throw refusal('INVALID_REQUEST', 409, 'Microsoft 365 is not connected for Sign', 'sharepoint_not_connected', requestId);
      }
      throw new AramoError('INTERNAL_ERROR', 'SharePoint did not answer', 502, { requestId, details: { reason: 'sharepoint_unavailable' } });
    }
  }

  private graphHttp(e: unknown, tenant_id: string, requestId: string): never {
    if (e instanceof AramoError) throw e;
    if (e instanceof CloudProviderError) {
      if (e.kind === 'unauthorized') this.tokens.invalidate(tenant_id);
      if (e.kind === 'forbidden') throw refusal('NOT_FOUND', 404, 'That SharePoint site is not available to Aramo', 'sharepoint_site_not_granted', requestId);
      if (e.kind === 'not_found') throw refusal('NOT_FOUND', 404, 'The file, folder or library was not found', 'sharepoint_library_not_found', requestId);
      if (e.kind === 'too_large') throw refusal('VALIDATION_ERROR', 413, 'The file is larger than 25 MB', 'cloud_file_too_large', requestId);
    }
    throw new AramoError('INTERNAL_ERROR', 'SharePoint did not answer', 502, { requestId, details: { reason: 'sharepoint_unavailable' } });
  }

  /** A granted site's libraries (cached briefly per tenant and site). */
  private async libraries(tenant_id: string, site_id: string, token: string, now: number = Date.now()): Promise<SharePointLibrary[]> {
    const key = `${tenant_id}|${site_id}`;
    const hit = this.libraryCache.get(key);
    if (hit !== undefined && hit.until > now) return hit.libraries;
    const libraries = await listSiteLibraries(token, this.fetchFn, site_id);
    this.libraryCache.set(key, { libraries, until: now + LIBRARY_CACHE_MS });
    return libraries;
  }

  /** The library must belong to the granted site (a library of a revoked site is never used). */
  private async library(tenant_id: string, site_id: string, drive_id: unknown, token: string, requestId: string): Promise<SharePointLibrary> {
    if (typeof drive_id !== 'string' || drive_id.length === 0 || drive_id.length > MAX_ID) {
      throw refusal('VALIDATION_ERROR', 400, 'drive_id is required', 'invalid_drive_id', requestId, { field: 'drive_id' });
    }
    let libs: SharePointLibrary[];
    try {
      libs = await this.libraries(tenant_id, site_id, token);
    } catch (e) {
      return this.graphHttp(e, tenant_id, requestId);
    }
    const lib = libs.find((l) => l.drive_id === drive_id);
    if (lib === undefined) throw refusal('NOT_FOUND', 404, 'That document library was not found', 'sharepoint_library_not_found', requestId);
    return lib;
  }

  // ── configure (Sign Settings → SharePoint filing) ──

  async filingView(auth: AuthContextType, requestId: string): Promise<SharePointFilingView> {
    const can_manage = auth.scopes.includes(ESIGN_SCOPE.SETTINGS_MANAGE);
    const off: SharePointFilingView = { available: false, can_manage: false, connected: false, sites: [], filing: null };
    if (!(await this.business(auth.tenant_id, requestId))) return off;
    if (!(await this.planAllows(auth.tenant_id, auth.sub))) return off;
    const conn = await this.connection(auth.tenant_id);
    const sites = grantedSites(conn);
    const f = await this.repo.filing(auth.tenant_id);
    return {
      available: true,
      can_manage,
      connected: signConnected(conn),
      sites: sites.map((s) => ({ site_id: s.site_id, site_url: s.site_url, display_name: s.display_name })),
      filing:
        f === null
          ? null
          : {
              enabled: f.enabled,
              site_id: f.site_id,
              site_name: f.site_name,
              drive_id: f.drive_id,
              drive_name: f.drive_name,
              folder_path: f.folder_path,
              configured_at: f.configured_at.toISOString(),
              site_granted: sites.some((s) => s.site_id === f.site_id),
            },
    };
  }

  async siteLibraries(auth: AuthContextType, site_id: string, requestId: string): Promise<{ libraries: SharePointLibraryView[] }> {
    const site = await this.grantedSite(auth, site_id, requestId);
    const token = await this.token(auth.tenant_id, requestId);
    let libs: SharePointLibrary[];
    try {
      libs = await this.libraries(auth.tenant_id, site.site_id, token);
    } catch (e) {
      return this.graphHttp(e, auth.tenant_id, requestId);
    }
    return { libraries: libs.map((l) => ({ site_id: site.site_id, site_name: site.display_name, drive_id: l.drive_id, name: l.name })) };
  }

  async putFiling(auth: AuthContextType, body: { site_id?: unknown; drive_id?: unknown; folder_path?: unknown } | undefined, requestId: string, now: Date = new Date()): Promise<SharePointFilingView> {
    const site = await this.grantedSite(auth, body?.site_id, requestId);
    const folder_path = normalizeSharePointFolderPath(body?.folder_path);
    if (folder_path === null) throw refusal('VALIDATION_ERROR', 400, 'folder_path cannot be used in SharePoint', 'sharepoint_folder_invalid', requestId, { field: 'folder_path' });
    const token = await this.token(auth.tenant_id, requestId);
    const lib = await this.library(auth.tenant_id, site.site_id, body?.drive_id, token, requestId);
    await this.repo.putFiling(
      auth.tenant_id,
      { site_id: site.site_id, site_name: site.display_name.slice(0, 200), drive_id: lib.drive_id, drive_name: lib.name.slice(0, 200), folder_path, configured_by: auth.sub },
      now,
    );
    this.log.log(`sharepoint filing set tenant=${auth.tenant_id} by=${auth.sub} request=${requestId}`);
    return this.filingView(auth, requestId);
  }

  async disableFiling(auth: AuthContextType, requestId: string, now: Date = new Date()): Promise<SharePointFilingView> {
    // Turning off is always allowed to a Business admin (even after the plan key or connection went).
    if (!(await this.business(auth.tenant_id, requestId))) {
      throw refusal('INSUFFICIENT_PERMISSIONS', 403, 'SharePoint is available for organizations only', 'sharepoint_business_only', requestId);
    }
    await this.repo.disableFiling(auth.tenant_id, now);
    this.log.log(`sharepoint filing off tenant=${auth.tenant_id} by=${auth.sub} request=${requestId}`);
    return this.filingView(auth, requestId);
  }

  // ── pick (A3 picker, SharePoint source) ──

  async sources(auth: AuthContextType, requestId: string): Promise<SharePointSourcesView> {
    if (!(await this.business(auth.tenant_id, requestId)) || !(await this.planAllows(auth.tenant_id, auth.sub))) return { available: false, libraries: [] };
    const conn = await this.connection(auth.tenant_id);
    const sites = grantedSites(conn);
    if (sites.length === 0) return { available: true, libraries: [] };
    const token = await this.token(auth.tenant_id, requestId);
    const out: SharePointLibraryView[] = [];
    for (const s of sites) {
      try {
        for (const l of await this.libraries(auth.tenant_id, s.site_id, token)) out.push({ site_id: s.site_id, site_name: s.display_name, drive_id: l.drive_id, name: l.name });
      } catch (e) {
        // One site that no longer answers (grant removed at Microsoft) never hides the others.
        if (e instanceof CloudProviderError && e.kind === 'unauthorized') this.tokens.invalidate(auth.tenant_id);
        this.log.warn(`sharepoint libraries not listed for one site: ${(e as Error).name}`);
      }
    }
    return { available: true, libraries: out };
  }

  async items(
    auth: AuthContextType,
    q: { site_id?: unknown; drive_id?: unknown; folder_id?: unknown; q?: unknown; cursor?: unknown; folders?: unknown; include_word?: unknown },
    requestId: string,
  ): Promise<{ items: CloudItem[]; next_cursor: string | null }> {
    const site = await this.grantedSite(auth, q.site_id, requestId);
    const text = (v: unknown, max: number, field: string): string | null => {
      if (v === undefined || v === null || v === '') return null;
      if (typeof v !== 'string' || v.length > max) throw refusal('VALIDATION_ERROR', 400, `${field} is invalid`, 'invalid_query', requestId, { field });
      return v;
    };
    const query = text(q.q, MAX_QUERY, 'q')?.trim() || null;
    const folder_id = text(q.folder_id, MAX_ID, 'folder_id');
    const cursor = text(q.cursor, MAX_CURSOR, 'cursor');
    const folders_only = q.folders === '1' || q.folders === 'true';
    const word = (q.include_word === '1' || q.include_word === 'true') && this.wordConversion?.enabled === true;
    const token = await this.token(auth.tenant_id, requestId);
    const lib = await this.library(auth.tenant_id, site.site_id, q.drive_id, token, requestId);
    try {
      return await sharePointLibraryClient(token, this.fetchFn, lib.drive_id).list({ folder_id, query, cursor, folders_only, extensions: word ? ['pdf', 'docx', 'doc'] : ['pdf'] });
    } catch (e) {
      return this.graphHttp(e, auth.tenant_id, requestId);
    }
  }

  /** The same answer (and ETag) as POST envelopes/:id/documents, through the same upload. */
  async importFile(
    auth: AuthContextType,
    envelope_id: string,
    body: { site_id?: unknown; drive_id?: unknown; file_id?: unknown } | undefined,
    requestId: string,
    opts: { ifMatch?: string; idempotencyKey?: string } = {},
  ) {
    const site = await this.grantedSite(auth, body?.site_id, requestId);
    const file_id = body?.file_id;
    if (typeof file_id !== 'string' || file_id.length === 0 || file_id.length > MAX_ID) throw refusal('VALIDATION_ERROR', 400, 'file_id is required', 'invalid_file_id', requestId, { field: 'file_id' });
    await this.context.assertCanAuthor(auth, requestId);
    const token = await this.token(auth.tenant_id, requestId);
    const lib = await this.library(auth.tenant_id, site.site_id, body?.drive_id, token, requestId);
    const client = sharePointLibraryClient(token, this.fetchFn, lib.drive_id);
    let file: { name: string; bytes: Uint8Array };
    try {
      const meta = await client.metadata(file_id);
      if (meta.kind !== 'file') throw refusal('VALIDATION_ERROR', 400, 'Choose a file, not a folder', 'cloud_not_a_file', requestId);
      const ext = extensionOf(meta.name);
      const limit = ext === 'docx' || ext === 'doc' ? MAX_WORD_BYTES : MAX_PDF_BYTES;
      if (meta.size !== null && meta.size > limit) throw new CloudProviderError('too_large', null, 'declared size over the limit');
      file = { name: meta.name, bytes: await client.download(file_id, limit) };
    } catch (e) {
      return this.graphHttp(e, auth.tenant_id, requestId);
    }
    // The upload decides everything else, exactly as for a file from the device.
    return this.envelopes.upload(
      auth,
      envelope_id,
      { filename: file.name, title: titleFromFilename(file.name), content_base64: Buffer.from(file.bytes).toString('base64') },
      requestId,
      opts,
    );
  }

  // ── show (agreement page) ──

  async copy(auth: AuthContextType, envelope_id: string, requestId: string): Promise<SharePointCopyView> {
    if (!UUID_RE.test(envelope_id)) throw new AramoError('ENVELOPE_NOT_FOUND', `envelope ${envelope_id.slice(0, 64)} not found`, 404, { requestId });
    if (!(await this.business(auth.tenant_id, requestId))) return { filed: null, status: null };
    // The sender's view: the caller must be able to see the envelope.
    await this.envelopes.assertVisible(auth, envelope_id, requestId);
    const [copies, job] = await Promise.all([this.repo.filedCopies(auth.tenant_id, envelope_id), this.repo.filingJobFor(auth.tenant_id, envelope_id)]);
    const latest = copies[copies.length - 1];
    const status = job?.status === 'PENDING' ? 'pending' : job?.status === 'FAILED' ? 'failed' : job?.status === 'SKIPPED' ? 'skipped' : null;
    return {
      filed: latest === undefined ? null : { filed_at: latest.filed_at.toISOString(), web_url: copies[0]?.web_url ?? null, files: copies.length },
      status,
    };
  }

  // ── file (run by SignSharePointFilingWorker) ──

  /** One filing job: the outcome to record. Never throws. */
  async runFilingJob(job: SharePointFilingJobRow, now: Date = new Date()): Promise<SharePointFilingOutcome> {
    const attempts = Math.min(job.attempts + 1, MAX_SHAREPOINT_FILING_ATTEMPTS);
    const end = (status: 'DONE' | 'SKIPPED' | 'FAILED', reason: string | null): SharePointFilingOutcome => ({ status, reason, attempts, next_attempt_at: now });
    const retry = (reason: string): SharePointFilingOutcome =>
      attempts >= MAX_SHAREPOINT_FILING_ATTEMPTS ? end('FAILED', reason) : { status: 'PENDING', reason, attempts, next_attempt_at: new Date(now.getTime() + backoffMs(attempts)) };
    const requestId = `sharepoint-filing-${job.id}`;
    let filing: SharePointFilingRow | null;
    try {
      filing = await this.repo.filing(job.tenant_id);
      if (filing === null || !filing.enabled) return end('SKIPPED', 'filing_off');
      if (!(await this.business(job.tenant_id, requestId))) return end('SKIPPED', 'sharepoint_business_only');
      if (!(await this.planAllows(job.tenant_id, filing.configured_by))) return end('SKIPPED', 'plan_key_off');
      const conn = await this.connection(job.tenant_id);
      if (conn === null || conn.status !== 'CONNECTED') return end('SKIPPED', 'sharepoint_not_connected');
      if (!conn.sign_enabled) return end('SKIPPED', 'sign_not_enabled');
      if (!grantedSites(conn).some((s) => s.site_id === filing?.site_id)) return end('SKIPPED', 'site_revoked');
    } catch (e) {
      this.log.warn(`sharepoint filing attempt ${attempts} could not check the organization: ${(e as Error).name}`);
      return retry('sharepoint_unavailable');
    }
    let token: string;
    try {
      token = await this.tokens.token(job.tenant_id, now);
    } catch (e) {
      if (e instanceof OrgMicrosoftTokenError && e.reason !== 'unavailable') return end('SKIPPED', 'sharepoint_not_connected');
      return retry('sharepoint_unavailable');
    }
    // The organization's copy is read under a Sign admin's organization-wide read (the admin who
    // chose the library), as their own request would.
    const auth = {
      sub: filing.configured_by,
      consumer_type: 'sign',
      actor_kind: 'user',
      tenant_id: job.tenant_id,
      scopes: [ESIGN_SCOPE.ENVELOPE_READ, ESIGN_SCOPE.ENVELOPE_READ_ALL],
      iat: Math.floor(now.getTime() / 1000),
      exp: Math.floor(now.getTime() / 1000) + 300,
    } as AuthContextType;
    let bundle: Awaited<ReturnType<SenderEnvelopeService['executed']>>;
    let completed_at: Date | null;
    try {
      bundle = await this.envelopes.executed(auth, job.envelope_id, requestId);
      completed_at = await this.repo.completedAt(job.tenant_id, job.envelope_id);
    } catch (e) {
      const status = e instanceof AramoError ? e.statusCode : 0;
      // Gone, purged or not readable: nothing to file.
      if (status === 403 || status === 404 || status === 409 || status === 410) return end('SKIPPED', 'envelope_unavailable');
      return retry('envelope_unavailable');
    }
    try {
      const client = sharePointLibraryClient(token, this.fetchFn, filing.drive_id);
      const folder = await client.ensureFolderPath(sharePointFilingSegments(filing.folder_path, completed_at ?? job.created_at));
      const recorded = new Map((await this.repo.filedCopies(job.tenant_id, job.envelope_id)).map((r) => [r.document_id, r]));
      for (const d of bundle.documents) {
        const bytes = new Uint8Array(Buffer.from(d.executed_base64, 'base64'));
        const rec = recorded.get(d.envelope_document_id);
        let out: { id: string; name: string; web_url: string | null } | null = null;
        if (rec !== undefined && rec.drive_id === filing.drive_id && rec.folder_id === folder.id) {
          try {
            out = await client.replace(rec.item_id, bytes);
          } catch (e) {
            // Deleted in SharePoint: file a new copy below.
            if (!(e instanceof CloudProviderError) || e.kind !== 'not_found') throw e;
          }
        }
        if (out === null) out = await client.upload(folder, signedCopyName(d.title), bytes);
        await this.repo.putFiledCopy(
          job.tenant_id,
          job.envelope_id,
          { document_id: d.envelope_document_id, site_id: filing.site_id, drive_id: filing.drive_id, item_id: out.id, folder_id: folder.id, name: out.name, web_url: out.web_url },
          now,
        );
      }
      return end('DONE', null);
    } catch (e) {
      if (e instanceof CloudProviderError) {
        if (e.kind === 'unauthorized') this.tokens.invalidate(job.tenant_id);
        // Sites.Selected: Microsoft refuses a site whose grant was removed there.
        if (e.kind === 'forbidden' && e.status === 403) return end('SKIPPED', 'site_revoked');
        // A file in the library already has the year or month folder's name.
        if (e.kind === 'forbidden') return end('FAILED', 'sharepoint_folder_invalid');
        if (e.kind === 'not_found') return end('FAILED', 'sharepoint_library_not_found');
      }
      this.log.warn(`sharepoint filing attempt ${attempts} failed: ${(e as Error).name}`);
      return retry('sharepoint_unavailable');
    }
  }
}

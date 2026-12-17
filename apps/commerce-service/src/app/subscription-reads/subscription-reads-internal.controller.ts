import { Body, Controller, Get, Header, HttpCode, HttpStatus, Inject, Optional, Post, Query, UseGuards } from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import {
  BILLABLE_PRODUCT_KEYS,
  COMMERCE_UUID_RE,
  LEGAL_DOCUMENTS,
  LEGAL_DOCUMENT_REGISTRY,
  commerceS2sBodyDigest,
  decodeCommerceWire,
  encodeCommerceWire,
  type BillableProductKey,
  type LegalDocumentVersion,
  type PersonalSignupMode,
} from '@aramo/commerce-contracts';
import {
  AllowanceService,
  BillingRegionService,
  CapacityService,
  FreePersonalSubscriptionService,
  LegalAcceptanceService,
  LegalChangeNoticeRepository,
  SeatBillingService,
  SignTemplateEntitlementService,
  SubscriptionLifecycleService,
} from '@aramo/subscription';

import { CommerceS2sRequestGuard } from '../s2s/commerce-s2s-request.guard.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) S3 — the subscription read contracts (R-9, R-10, D-4), served by the owner of
// the subscription schema from exactly the services the callers used in-process. Private network only; every route
// is verified by CommerceS2sRequestGuard (per-route callers in COMMERCE_S2S_ROUTE_CALLERS). The literal paths equal
// @aramo/commerce-contracts COMMERCE_*_PATH (subscription-contract.ts; the contract spec pins the parity).
// Answers are encodeCommerceWire'd (Dates tagged); POST bodies are decodeCommerceWire'd after the body_sha256 check
// over the encoded body. Never cached. A bad parameter or body field is 400 VALIDATION_ERROR.

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const KEY = /^[a-z][a-z0-9_.-]{0,63}$/;
const COUNTRY = /^[A-Z]{2}$/;

function invalid(requestId: string, field: string): AramoError {
  return new AramoError('VALIDATION_ERROR', `${field} is missing or not valid`, 400, { requestId, details: { reason: `invalid_${field}`, field } });
}

class In {
  constructor(
    private readonly requestId: string,
    private readonly legalDocs: readonly LegalDocumentVersion[] = LEGAL_DOCUMENTS,
  ) {}
  uuid(v: unknown, field: string): string {
    if (typeof v !== 'string' || !COMMERCE_UUID_RE.test(v)) throw invalid(this.requestId, field);
    return v;
  }
  uuidOrNull(v: unknown, field: string): string | null {
    return v === null ? null : this.uuid(v, field);
  }
  product(v: unknown): BillableProductKey {
    if (typeof v !== 'string' || !(BILLABLE_PRODUCT_KEYS as readonly string[]).includes(v)) throw invalid(this.requestId, 'product_key');
    return v as BillableProductKey;
  }
  key(v: unknown, field: string): string {
    if (typeof v !== 'string' || !KEY.test(v)) throw invalid(this.requestId, field);
    return v;
  }
  text(v: unknown, field: string, max = 512): string {
    if (typeof v !== 'string' || v.length === 0 || v.length > max) throw invalid(this.requestId, field);
    return v;
  }
  textOrNull(v: unknown, field: string, max = 512): string | null {
    return v === null ? null : this.text(v, field, max);
  }
  /** A query `at` (ISO, optional). */
  atQuery(v: unknown): Date | undefined {
    if (v === undefined) return undefined;
    if (typeof v !== 'string' || !ISO.test(v) || Number.isNaN(Date.parse(v))) throw invalid(this.requestId, 'at');
    return new Date(v);
  }
  /** A decoded body Date (required) or optional `at`. */
  date(v: unknown, field: string): Date {
    if (!(v instanceof Date) || Number.isNaN(v.getTime())) throw invalid(this.requestId, field);
    return v;
  }
  optDate(v: unknown, field: string): Date | undefined {
    return v === undefined ? undefined : this.date(v, field);
  }
  /** The server's own registry entry for a document the caller names (never the caller's copy of it). */
  document(v: unknown): LegalDocumentVersion {
    if (!isObj(v)) throw invalid(this.requestId, 'document');
    const doc = this.legalDocs.find((d) => d.key === v['key'] && d.version === v['version']);
    if (doc === undefined || doc.sha256 !== v['sha256']) throw invalid(this.requestId, 'document');
    return doc;
  }
}

@Controller('internal/commerce')
@UseGuards(CommerceS2sRequestGuard)
export class SubscriptionReadsInternalController {
  constructor(
    private readonly lifecycle: SubscriptionLifecycleService,
    private readonly templatePlans: SignTemplateEntitlementService,
    private readonly free: FreePersonalSubscriptionService,
    private readonly allowances: AllowanceService,
    private readonly capacity: CapacityService,
    private readonly seats: SeatBillingService,
    private readonly legal: LegalAcceptanceService,
    private readonly notices: LegalChangeNoticeRepository,
    private readonly regions: BillingRegionService,
    // The legal registry the acceptances are checked against: the shipped LEGAL_DOCUMENTS unless a deployment binds
    // LEGAL_DOCUMENT_REGISTRY (as SubscriptionLifecycleService / SelfServiceBillingService read it; none does in production).
    @Optional() @Inject(LEGAL_DOCUMENT_REGISTRY) legalRegistry?: readonly LegalDocumentVersion[],
  ) {
    this.legalDocs = legalRegistry ?? LEGAL_DOCUMENTS;
  }

  private readonly legalDocs: readonly LegalDocumentVersion[];

  // ── reads ──

  @Get('accounts')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async account(@Query() q: Obj, @RequestId() requestId: string): Promise<unknown> {
    const i = new In(requestId, this.legalDocs);
    const at = i.atQuery(q['at']);
    return encodeCommerceWire(await this.lifecycle.account(i.uuid(q['tenant_id'], 'tenant_id'), i.product(q['product_key']), i.key(q['allowance_key'], 'allowance_key'), ...(at === undefined ? [] : [at])));
  }

  @Get('accounts/billing-events')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async billingEvents(@Query() q: Obj, @RequestId() requestId: string): Promise<unknown> {
    const i = new In(requestId, this.legalDocs);
    const tenant_id = i.uuid(q['tenant_id'], 'tenant_id');
    const raw = q['limit'];
    if (raw !== undefined && (typeof raw !== 'string' || !/^[0-9]{1,3}$/.test(raw))) throw invalid(requestId, 'limit');
    const events = await this.lifecycle.recentBillingEvents(tenant_id, ...(raw === undefined ? [] : [Number(raw)]));
    return encodeCommerceWire({ events });
  }

  @Get('sign/template-plan')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async templatePlan(@Query() q: Obj, @RequestId() requestId: string): Promise<unknown> {
    const i = new In(requestId, this.legalDocs);
    const at = i.atQuery(q['at']);
    return encodeCommerceWire(await this.templatePlans.of(i.uuid(q['tenant_id'], 'tenant_id'), ...(at === undefined ? [] : [at])));
  }

  @Get('allowances/status')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async allowanceStatus(@Query() q: Obj, @RequestId() requestId: string): Promise<unknown> {
    const i = new In(requestId, this.legalDocs);
    const at = i.atQuery(q['at']);
    return encodeCommerceWire(await this.allowances.getStatus(i.uuid(q['tenant_id'], 'tenant_id'), i.product(q['product_key']), i.key(q['allowance_key'], 'allowance_key'), ...(at === undefined ? [] : [at])));
  }

  @Get('allowances/stale')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async allowanceStale(@Query() q: Obj, @RequestId() requestId: string): Promise<unknown> {
    const i = new In(requestId, this.legalDocs);
    const send_keys = await this.allowances.staleReservations(i.uuid(q['tenant_id'], 'tenant_id'), i.product(q['product_key']), i.key(q['allowance_key'], 'allowance_key'), i.atQuery(q['at']));
    return { send_keys };
  }

  @Get('tenants/seat-limit')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async seatLimit(@Query() q: Obj, @RequestId() requestId: string): Promise<unknown> {
    const i = new In(requestId, this.legalDocs);
    const at = i.atQuery(q['at']);
    return { seat_limit: await this.seats.seatLimit(i.uuid(q['tenant_id'], 'tenant_id'), i.product(q['product_key']), ...(at === undefined ? [] : [at])) };
  }

  @Get('billing-regions')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async billingRegion(@Query('country') country: unknown, @RequestId() requestId: string): Promise<unknown> {
    if (typeof country !== 'string' || !COUNTRY.test(country)) throw invalid(requestId, 'country');
    return encodeCommerceWire({ region: await this.regions.get(country) });
  }

  // ── commands (and the two body-keyed reads) ──

  @Post('personal/free-subscription')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async ensureFree(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    const [b, i] = this.body(digest, raw, requestId);
    const mode = b['mode'];
    if (mode !== 'off' && mode !== 'invite' && mode !== 'open') throw invalid(requestId, 'mode');
    const at = i.optDate(b['at'], 'at');
    return encodeCommerceWire(
      await this.free.ensure({
        tenant_id: i.uuid(b['tenant_id'], 'tenant_id'),
        product_key: i.product(b['product_key']),
        tenant_kind: i.text(b['tenant_kind'], 'tenant_kind', 32),
        tenant_status: i.text(b['tenant_status'], 'tenant_status', 32),
        mode: mode as PersonalSignupMode,
        ...(at === undefined ? {} : { at }),
      }),
    );
  }

  @Post('allowances/reserve')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async reserve(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    const [b, i] = this.body(digest, raw, requestId);
    const at = i.optDate(b['at'], 'at');
    const ttl = b['ttl_ms'];
    if (ttl !== undefined && (typeof ttl !== 'number' || !Number.isSafeInteger(ttl) || ttl <= 0)) throw invalid(requestId, 'ttl_ms');
    return encodeCommerceWire(
      await this.allowances.reserve({
        ...this.allowanceKey(b, i),
        ...(at === undefined ? {} : { at }),
        ...(ttl === undefined ? {} : { ttl_ms: ttl }),
      }),
    );
  }

  @Post('allowances/consume')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async consume(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    const [b, i] = this.body(digest, raw, requestId);
    const at = i.optDate(b['at'], 'at');
    const result = await this.allowances.consume({ ...this.allowanceKey(b, i), usage_event_type: i.key(b['usage_event_type'], 'usage_event_type'), ...(at === undefined ? {} : { at }) });
    return { result };
  }

  @Post('allowances/release')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async release(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    const [b, i] = this.body(digest, raw, requestId);
    const at = i.optDate(b['at'], 'at');
    return { released: await this.allowances.release({ ...this.allowanceKey(b, i), ...(at === undefined ? {} : { at }) }) };
  }

  @Post('capacity/reserve')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async capacityReserve(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    const [b, i] = this.body(digest, raw, requestId);
    const at = i.optDate(b['at'], 'at');
    const quantity = b['quantity'];
    if (typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity < 0) throw invalid(requestId, 'quantity');
    const enforce = b['enforce'];
    if (enforce !== undefined && typeof enforce !== 'boolean') throw invalid(requestId, 'enforce');
    return encodeCommerceWire(
      await this.capacity.reserve({
        ...this.capacityKey(b, i),
        quantity,
        ...(enforce === undefined ? {} : { enforce }),
        ...(at === undefined ? {} : { at }),
      }),
    );
  }

  @Post('capacity/release')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async capacityRelease(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    const [b, i] = this.body(digest, raw, requestId);
    const at = i.optDate(b['at'], 'at');
    return { released: await this.capacity.release({ ...this.capacityKey(b, i), ...(at === undefined ? {} : { at }) }) };
  }

  @Post('legal-acceptances')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async legalRecord(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    const [b, i] = this.body(digest, raw, requestId);
    const context = b['context'];
    if (context !== 'SIGNUP' && context !== 'CHECKOUT') throw invalid(requestId, 'context');
    const origin = b['origin'];
    if (origin !== undefined && !isObj(origin)) throw invalid(requestId, 'origin');
    await this.legal.record({
      document: i.document(b['document']),
      context,
      context_ref: i.text(b['context_ref'], 'context_ref', 200),
      tenant_id: i.uuidOrNull(b['tenant_id'], 'tenant_id'),
      user_id: i.uuidOrNull(b['user_id'], 'user_id'),
      subject_email: i.textOrNull(b['subject_email'], 'subject_email', 320),
      accepted_at: i.date(b['accepted_at'], 'accepted_at'),
      ...(origin === undefined ? {} : { origin: { ip: i.textOrNull(origin['ip'], 'origin.ip', 64), user_agent: i.textOrNull(origin['user_agent'], 'origin.user_agent', 1024) } }),
    });
    return { recorded: true };
  }

  @Post('legal-acceptances/accepted')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async legalAccepted(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    const [b, i] = this.body(digest, raw, requestId);
    const keys = b['keys'];
    if (!Array.isArray(keys) || keys.length > 50 || !keys.every((k) => typeof k === 'string' && KEY.test(k))) throw invalid(requestId, 'keys');
    return { accepted: await this.legal.acceptedBy({ tenant_id: i.uuid(b['tenant_id'], 'tenant_id'), user_id: i.uuid(b['user_id'], 'user_id'), keys: keys as string[] }) };
  }

  @Post('legal-acceptances/in-app')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async legalInApp(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    const [b, i] = this.body(digest, raw, requestId);
    const result = await this.legal.recordInApp({
      document: i.document(b['document']),
      tenant_id: i.uuid(b['tenant_id'], 'tenant_id'),
      user_id: i.uuid(b['user_id'], 'user_id'),
      subject_email: i.textOrNull(b['subject_email'], 'subject_email', 320),
      ip: i.textOrNull(b['ip'], 'ip', 64),
      user_agent: i.textOrNull(b['user_agent'], 'user_agent', 1024),
      accepted_at: i.date(b['accepted_at'], 'accepted_at'),
    });
    return { result };
  }

  @Post('legal-notices/in-service')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async noticeEvent(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    const [b, i] = this.body(digest, raw, requestId);
    const n = b['notice'];
    if (!isObj(n)) throw invalid(requestId, 'notice');
    const event = n['event'];
    if (event !== 'SHOWN' && event !== 'ACKNOWLEDGED') throw invalid(requestId, 'event');
    const effective = n['effective_date'];
    if (typeof effective !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(effective)) throw invalid(requestId, 'effective_date');
    await this.notices.recordInService(
      {
        document_key: i.key(n['document_key'], 'document_key'),
        version: i.text(n['version'], 'version', 32),
        effective_date: effective,
        user_id: i.uuid(n['user_id'], 'user_id'),
        tenant_id: i.uuid(n['tenant_id'], 'tenant_id'),
        event,
      },
      i.date(b['now'], 'now'),
    );
    return { recorded: true };
  }

  @Post('legal-notices/acknowledged')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async noticesAcknowledged(@Query('body_sha256') digest: unknown, @Body() raw: unknown, @RequestId() requestId: string): Promise<unknown> {
    const [b, i] = this.body(digest, raw, requestId);
    const notices = b['notices'];
    if (!Array.isArray(notices) || notices.length > 50) throw invalid(requestId, 'notices');
    const list = notices.map((x) => {
      if (!isObj(x)) throw invalid(requestId, 'notices');
      return { document_key: i.key(x['document_key'], 'document_key'), version: i.text(x['version'], 'version', 32) };
    });
    return { acknowledged: [...(await this.notices.acknowledgedInService(i.uuid(b['user_id'], 'user_id'), list))].sort() };
  }

  // ── helpers ──

  /** Verifies body_sha256 over the ENCODED body (the guard signed the query), then decodes it. */
  private body(digest: unknown, raw: unknown, requestId: string): [Obj, In] {
    if (typeof digest !== 'string' || digest !== commerceS2sBodyDigest(raw)) {
      throw new AramoError('AUTH_REQUIRED', 'commerce service request body does not match its signature', 401, { requestId, details: { reason: 'body_digest_mismatch' } });
    }
    let decoded: unknown;
    try {
      decoded = decodeCommerceWire(raw);
    } catch {
      throw invalid(requestId, 'body');
    }
    if (!isObj(decoded)) throw invalid(requestId, 'body');
    return [decoded, new In(requestId, this.legalDocs)];
  }

  private allowanceKey(b: Obj, i: In) {
    return {
      tenant_id: i.uuid(b['tenant_id'], 'tenant_id'),
      product_key: i.product(b['product_key']),
      allowance_key: i.key(b['allowance_key'], 'allowance_key'),
      send_key: i.text(b['send_key'], 'send_key', 200),
    };
  }

  private capacityKey(b: Obj, i: In) {
    return {
      tenant_id: i.uuid(b['tenant_id'], 'tenant_id'),
      product_key: i.product(b['product_key']),
      capacity_key: i.key(b['capacity_key'], 'capacity_key'),
      ref: i.text(b['ref'], 'ref', 200),
    };
  }
}

import { resolve } from 'node:path';

import { MatchersV3, PactV4 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';

const { boolean, eachLike, fromProviderState, integer, like, regex, uuid } = MatchersV3;

// CCP-B2 (Aramo-CCP-Program-Build-Directive-v1_0-LOCKED §5.3 row B2; the common B-row
// obligation "Pact consumer contracts for every route the screen calls"; CCP-A10 §5
// "Extending the contracts") — the platform console's Catalog screen contract with
// platform-admin for the 4 catalog routes, allowed AND refused. Written to the SAME pact file
// as platform-commercial.consumer.test.ts (platform-web → platform-admin); the verifier's CCP
// route coverage gate requires each route to hold an allowed, a super_admin and a tenant-tier
// interaction.
//
// The Catalog screen ALSO calls POST /platform/commercial/change-requests (PLAN_VERSION_PUBLISH
// / PLAN_RETIRE) and POST …/{id}/submit to request publish and retire; this file adds the
// catalog_manager PLAN_VERSION_PUBLISH create interaction (the chain the screen relies on). The
// approval steps are contracted in platform-commercial.consumer.test.ts.
//
// Coverage — CCP-B2 routes (4):
//   GET   /platform/commercial/catalog
//   GET   /platform/commercial/catalog/versions/{versionId}
//   POST  /platform/commercial/catalog/plans/{planId}/drafts
//   PATCH /platform/commercial/catalog/versions/{versionId}
//   PATCH /platform/commercial/catalog/plans/{planId}   (PLAN-NAMES-1 Amendment A2: the Owner rename)
// Request shapes are byte-aligned with apps/platform-web/src/commercial/catalog/catalog-api.ts.

const provider = new PactV4({
  consumer: 'platform-web',
  provider: 'platform-admin',
  dir: resolve(__dirname, '../../../pacts'),
  logLevel: 'warn',
});

// ── fixtures (MUST match pact/provider/src/verify-platform-admin.ts) ──────────

const OP = {
  platform_owner: 'cca10000-0000-7000-8000-000000000001',
  finance_admin: 'cca10000-0000-7000-8000-000000000002',
  commercial_ops: 'cca10000-0000-7000-8000-000000000003',
  catalog_manager: 'cca10000-0000-7000-8000-000000000004',
  support_admin: 'cca10000-0000-7000-8000-000000000005',
  read_only_auditor: 'cca10000-0000-7000-8000-000000000006',
  super_admin: 'cca10000-0000-7000-8000-000000000007',
} as const;
type Role = keyof typeof OP;

const POLICY_V1 = '019a0000-0000-7000-8000-0000000cc201';
// Example ids for provider-state-injected ids (and for the gate refusals, which are answered
// before any lookup).
const EX_PLAN_ID = 'ccb20000-0000-7000-8000-0000000000a1';
const EX_VERSION_ID = 'ccb20000-0000-7000-8000-0000000000b1';
const EX_DRAFT_ID = 'ccb20000-0000-7000-8000-0000000000d1';
const UNKNOWN_VERSION_ID = 'ccb20000-0000-7000-8000-0000000000ff';
const EX_CHECKSUM = 'c'.repeat(64);

const CAT = '/platform/commercial/catalog';
const CR = '/platform/commercial/change-requests';

const platformSession = (role: Role) => ({ 'X-Aramo-Consumer': 'platform', Cookie: `aramo_access_token_platform=pact-${role}` });
const platformJson = (role: Role) => ({ ...platformSession(role), 'Content-Type': 'application/json' });
const TENANT_TIER = { 'X-Aramo-Consumer': 'recruiter', Cookie: 'aramo_access_token_recruiter=pact-recruiter' };
const TENANT_TIER_JSON = { ...TENANT_TIER, 'Content-Type': 'application/json' };

const ISO = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$';
const iso = (example = '2026-10-25T10:00:00.000Z') => regex(ISO, example);
const HEX64 = (example = EX_CHECKSUM) => regex('^[0-9a-f]{64}$', example);
const STATUS = (example: 'DRAFT' | 'PUBLISHED' | 'RETIRED') => regex('^(DRAFT|PUBLISHED|RETIRED)$', example);

// The always-present (never null) fields of a version's terms; nullable terms vary per plan
// (an unlimited allowance, a contract-priced plan) and are not pinned by type here.
const TERMS = like({
  sales_model: like('SELF_SERVICE'),
  contract_priced: boolean(false),
  envelopes_unlimited: boolean(false),
  envelopes_present: boolean(true),
  storage_unlimited: boolean(false),
  storage_present: boolean(true),
  // Sign Business per-seat pricing — ACCOUNT | SEAT (always present; ACCOUNT when the content has no price_unit).
  price_unit: like('ACCOUNT'),
  // Sign Monthly and Annual-Commitment Pricing v1.0 — always present (false: no explicit billing terms).
  explicit_terms: boolean(false),
});

function versionBody(o: { id?: unknown; status?: 'DRAFT' | 'PUBLISHED' | 'RETIRED'; version_number?: number } = {}): Record<string, unknown> {
  return {
    id: o.id ?? uuid(EX_VERSION_ID),
    plan_id: uuid(EX_PLAN_ID),
    version_number: integer(o.version_number ?? 1),
    status: o.status === undefined ? STATUS('PUBLISHED') : o.status,
    content_checksum: HEX64(),
    created_by: like('catalog_manager'),
    created_at: iso(),
    terms: TERMS,
    pinned_subscriptions: integer(0),
  };
}

const PLAN = {
  id: uuid(EX_PLAN_ID),
  key: like('aramo-sign-standard-business-v1'),
  product_key: 'sign',
  name: like('Standard Business'),
  status: like('ACTIVE'),
  sales_model: like('SELF_SERVICE'),
  sellable: boolean(true),
  display_order: integer(20),
};

// The Phase 5 error envelope (AramoExceptionFilter).
function errorBody(code: string, details: unknown): Record<string, unknown> {
  return { error: { code, message: like('refused'), request_id: like('req-1'), details } };
}
const missingScope = (scope: string) => errorBody('INSUFFICIENT_PERMISSIONS', { missing_scopes: [scope] });
const TIER_REFUSED = errorBody('INSUFFICIENT_PERMISSIONS', { reason: 'tenant_token_on_platform_route' });
const catalogConflict = (reason: string) => errorBody('COMMERCIAL_CATALOG_CONFLICT', { reason });

async function call(url: string, method: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  return { status: res.status, body: (text.length > 0 ? JSON.parse(text) : {}) as Record<string, unknown> };
}
const errCode = (b: Record<string, unknown>) => (b['error'] as { code?: string } | undefined)?.code;
const errReason = (b: Record<string, unknown>) => (b['error'] as { details?: { reason?: string } } | undefined)?.details?.reason;

interface GateRoute {
  name: string;
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  scope: string;
  body?: Record<string, unknown>;
}
const PATCH_BODY = { expected_content_checksum: EX_CHECKSUM, list_price_minor: 2400 };
/** A PNG header of `w` × `h` (the upload reads the size from the header only). */
const pngB64 = (w: number, h: number): string => {
  const b = Buffer.alloc(33);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b.toString('base64');
};
/** A PNG header of 945 × 2048: readable, but not an iPhone screenshot size (the upload refuses it, 422). */
const TINY_PNG = (() => {
  const b = Buffer.alloc(33);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(945, 16);
  b.writeUInt32BE(2048, 20);
  return b.toString('base64');
})();
const GATE_ROUTES: readonly GateRoute[] = [
  { name: 'GET catalog', method: 'GET', path: CAT, scope: 'platform:catalog:read' },
  { name: 'GET catalog/versions/{versionId}', method: 'GET', path: `${CAT}/versions/${EX_VERSION_ID}`, scope: 'platform:catalog:read' },
  { name: 'POST catalog/plans/{planId}/drafts', method: 'POST', path: `${CAT}/plans/${EX_PLAN_ID}/drafts`, scope: 'platform:catalog:draft', body: { from_version_id: EX_VERSION_ID } },
  { name: 'PATCH catalog/versions/{versionId}', method: 'PATCH', path: `${CAT}/versions/${EX_VERSION_ID}`, scope: 'platform:catalog:draft', body: PATCH_BODY },
  // CCP Billing Products Directive v1.0 (LOCKED) §3.4.
  { name: 'POST catalog/versions/{versionId}/billing-preview', method: 'POST', path: `${CAT}/versions/${EX_VERSION_ID}/billing-preview`, scope: 'platform:catalog:read', body: { products: [] } },
  { name: 'POST catalog/plans/{planId}/billing-assets/apple-review-screenshot', method: 'POST', path: `${CAT}/plans/${EX_PLAN_ID}/billing-assets/apple-review-screenshot`, scope: 'platform:catalog:draft', body: { file_name: 'plans.png', content_type: 'image/png', content_base64: TINY_PNG } },
  { name: 'POST catalog/billing-sync/{syncId}/retry', method: 'POST', path: `${CAT}/billing-sync/${UNKNOWN_VERSION_ID}/retry`, scope: 'platform:catalog:publish' },
  // PLAN-NAMES-1 Amendment A2 — the Owner rename.
  { name: 'PATCH catalog/plans/{planId}', method: 'PATCH', path: `${CAT}/plans/${EX_PLAN_ID}`, scope: 'platform:catalog:publish', body: { name: 'Business Pact', expected_name: 'Pact Plan 0001' } },
];

// ── GET /platform/commercial/catalog ──────────────────────────────────────────

describe('platform-web → GET /platform/commercial/catalog (CCP-B2)', () => {
  it('read_only_auditor reads the catalog: the sign registry, its plans and versions, and the publish chain (200)', async () => {
    await provider
      .addInteraction()
      .given('the Sign catalog holds its published v1 versions')
      .uponReceiving('a catalog read by a read-only auditor')
      .withRequest('GET', CAT, (b) => {
        b.headers(platformSession('read_only_auditor'));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          products: eachLike({ product_key: 'sign', plans: eachLike({ ...PLAN, versions: eachLike(versionBody()) }) }),
          publish_chain: {
            rule: 'FINANCE_THEN_OWNER',
            step_role_keys: ['finance_admin', 'platform_owner'],
            policy_version_id: uuid(POLICY_V1),
            policy_version_number: integer(1),
            approval_expiry_hours: integer(72),
          },
          // CCP PLAN_CREATE (catalog row 17): the AVAILABLE capability keys a new plan may name, and the
          // pending creations (any number, so typed as an array only).
          plan_create: {
            available_keys: eachLike({ product_key: 'sign', keys: eachLike(like('sign.envelopes')) }),
            pending: like([]),
          },
        });
      })
      .executeTest(async (mock) => {
        const res = await call(`${mock.url}${CAT}`, 'GET', platformSession('read_only_auditor'));
        expect(res.status).toBe(200);
        expect((res.body['products'] as { product_key: string }[])[0]?.product_key).toBe('sign');
      });
  });
});

// ── GET /platform/commercial/catalog/versions/{versionId} ─────────────────────

describe('platform-web → GET /platform/commercial/catalog/versions/{versionId} (CCP-B2)', () => {
  it('commercial_ops reads a published version with its pinned tenants (200)', async () => {
    await provider
      .addInteraction()
      .given('a published plan version with a pinned subscription exists')
      .uponReceiving('a plan version read by commercial ops')
      .withRequest('GET', fromProviderState(`${CAT}/versions/\${versionId}`, `${CAT}/versions/${EX_VERSION_ID}`), (b) => {
        b.headers(platformSession('commercial_ops'));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          version: { ...versionBody({ status: 'PUBLISHED' }), pinned_subscriptions: integer(1) },
          plan: PLAN,
          content: like({ format: 1 }),
          pinned_tenants: eachLike({ tenant_id: uuid('ccb20000-0000-7000-8000-0000000000c1'), name: like('Pact Catalog Tenant') }),
          // CCP Billing Products — the plan's billing products, eligible channels and carry-forward (arrays).
          billing_products: like([]),
          billing_eligible: like([]),
          billing_carry_forward: like([]),
        });
      })
      .executeTest(async (mock) => {
        const res = await call(`${mock.url}${CAT}/versions/${EX_VERSION_ID}`, 'GET', platformSession('commercial_ops'));
        expect(res.status).toBe(200);
      });
  });

  it('an unknown version → 404 NOT_FOUND', async () => {
    await provider
      .addInteraction()
      .given('platform operators are provisioned')
      .uponReceiving('a read of an unknown plan version')
      .withRequest('GET', `${CAT}/versions/${UNKNOWN_VERSION_ID}`, (b) => {
        b.headers(platformSession('read_only_auditor'));
      })
      .willRespondWith(404, (b) => {
        b.jsonBody(errorBody('NOT_FOUND', like({})));
      })
      .executeTest(async (mock) => {
        const res = await call(`${mock.url}${CAT}/versions/${UNKNOWN_VERSION_ID}`, 'GET', platformSession('read_only_auditor'));
        expect(res.status).toBe(404);
      });
  });
});

// ── POST /platform/commercial/catalog/plans/{planId}/drafts ───────────────────

describe('platform-web → POST /platform/commercial/catalog/plans/{planId}/drafts (CCP-B2)', () => {
  it('catalog_manager creates a draft from the published version (201)', async () => {
    await provider
      .addInteraction()
      .given('a plan without a draft version exists')
      .uponReceiving('a draft creation by a catalog manager')
      .withRequest('POST', fromProviderState(`${CAT}/plans/\${planId}/drafts`, `${CAT}/plans/${EX_PLAN_ID}/drafts`), (b) => {
        b.headers(platformJson('catalog_manager')).jsonBody({ from_version_id: fromProviderState('${versionId}', EX_VERSION_ID) });
      })
      .willRespondWith(201, (b) => {
        b.jsonBody({ version: versionBody({ id: uuid(EX_DRAFT_ID), status: 'DRAFT', version_number: 2 }) });
      })
      .executeTest(async (mock) => {
        const res = await call(`${mock.url}${CAT}/plans/${EX_PLAN_ID}/drafts`, 'POST', platformJson('catalog_manager'), { from_version_id: EX_VERSION_ID });
        expect(res.status).toBe(201);
      });
  });

  it('a second draft on the same plan → 409 COMMERCIAL_CATALOG_CONFLICT draft_exists', async () => {
    await provider
      .addInteraction()
      .given('a draft plan version exists')
      .uponReceiving('a second draft on a plan that already has one')
      .withRequest('POST', fromProviderState(`${CAT}/plans/\${planId}/drafts`, `${CAT}/plans/${EX_PLAN_ID}/drafts`), (b) => {
        b.headers(platformJson('catalog_manager')).jsonBody({ from_version_id: fromProviderState('${publishedVersionId}', EX_VERSION_ID) });
      })
      .willRespondWith(409, (b) => {
        b.jsonBody(catalogConflict('draft_exists'));
      })
      .executeTest(async (mock) => {
        const res = await call(`${mock.url}${CAT}/plans/${EX_PLAN_ID}/drafts`, 'POST', platformJson('catalog_manager'), { from_version_id: EX_VERSION_ID });
        expect(res.status).toBe(409);
        expect(errReason(res.body)).toBe('draft_exists');
      });
  });

  it('finance_admin (no platform:catalog:draft) → 403', async () => {
    const body = { from_version_id: EX_VERSION_ID };
    await provider
      .addInteraction()
      .given('platform operators are provisioned')
      .uponReceiving('a draft creation by a role without the draft scope')
      .withRequest('POST', `${CAT}/plans/${EX_PLAN_ID}/drafts`, (b) => {
        b.headers(platformJson('finance_admin')).jsonBody(body);
      })
      .willRespondWith(403, (b) => {
        b.jsonBody(missingScope('platform:catalog:draft'));
      })
      .executeTest(async (mock) => {
        const res = await call(`${mock.url}${CAT}/plans/${EX_PLAN_ID}/drafts`, 'POST', platformJson('finance_admin'), body);
        expect(res.status).toBe(403);
      });
  });
});

// ── PATCH /platform/commercial/catalog/versions/{versionId} ───────────────────

describe('platform-web → PATCH /platform/commercial/catalog/versions/{versionId} (CCP-B2)', () => {
  it('catalog_manager edits a draft price (200)', async () => {
    await provider
      .addInteraction()
      .given('a draft plan version exists')
      .uponReceiving('a draft edit by a catalog manager')
      .withRequest('PATCH', fromProviderState(`${CAT}/versions/\${versionId}`, `${CAT}/versions/${EX_DRAFT_ID}`), (b) => {
        b.headers(platformJson('catalog_manager')).jsonBody({ expected_content_checksum: fromProviderState('${checksum}', EX_CHECKSUM), list_price_minor: 2400 });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ version: { ...versionBody({ id: uuid(EX_DRAFT_ID), status: 'DRAFT', version_number: 2 }), terms: like({ list_price_minor: 2400, contract_priced: boolean(false) }) } });
      })
      .executeTest(async (mock) => {
        const res = await call(`${mock.url}${CAT}/versions/${EX_DRAFT_ID}`, 'PATCH', platformJson('catalog_manager'), PATCH_BODY);
        expect(res.status).toBe(200);
      });
  });

  // Sign Business per-seat pricing (directive v1.0 §3.4.2) — the draft's price unit. The provider's draft
  // plan has no tenant kind: ACCOUNT is accepted; SEAT is refused 422 price_unit_not_applicable (only a
  // BUSINESS self-service plan with a list price may be priced per seat).
  it('catalog_manager sets the draft price unit to ACCOUNT (200)', async () => {
    await provider
      .addInteraction()
      .given('a draft plan version exists')
      .uponReceiving('a draft price-unit edit to per organization by a catalog manager')
      .withRequest('PATCH', fromProviderState(`${CAT}/versions/\${versionId}`, `${CAT}/versions/${EX_DRAFT_ID}`), (b) => {
        b.headers(platformJson('catalog_manager')).jsonBody({ expected_content_checksum: fromProviderState('${checksum}', EX_CHECKSUM), price_unit: 'ACCOUNT' });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ version: { ...versionBody({ id: uuid(EX_DRAFT_ID), status: 'DRAFT', version_number: 2 }), terms: like({ price_unit: 'ACCOUNT' }) } });
      })
      .executeTest(async (mock) => {
        const res = await call(`${mock.url}${CAT}/versions/${EX_DRAFT_ID}`, 'PATCH', platformJson('catalog_manager'), { expected_content_checksum: EX_CHECKSUM, price_unit: 'ACCOUNT' });
        expect(res.status).toBe(200);
      });
  });

  it('SEAT on a plan that is not a BUSINESS self-service plan → 422 VALIDATION_ERROR price_unit_not_applicable', async () => {
    await provider
      .addInteraction()
      .given('a draft plan version exists')
      .uponReceiving('a per-seat price unit on a draft of a plan with no tenant kind')
      .withRequest('PATCH', fromProviderState(`${CAT}/versions/\${versionId}`, `${CAT}/versions/${EX_DRAFT_ID}`), (b) => {
        b.headers(platformJson('catalog_manager')).jsonBody({ expected_content_checksum: fromProviderState('${checksum}', EX_CHECKSUM), price_unit: 'SEAT' });
      })
      .willRespondWith(422, (b) => {
        b.jsonBody(errorBody('VALIDATION_ERROR', { reason: 'price_unit_not_applicable' }));
      })
      .executeTest(async (mock) => {
        const res = await call(`${mock.url}${CAT}/versions/${EX_DRAFT_ID}`, 'PATCH', platformJson('catalog_manager'), { expected_content_checksum: EX_CHECKSUM, price_unit: 'SEAT' });
        expect(res.status).toBe(422);
      });
  });

  it('an edit of a PUBLISHED version → 409 COMMERCIAL_CATALOG_CONFLICT not_draft (published versions are immutable)', async () => {
    await provider
      .addInteraction()
      .given('a published plan version with a pinned subscription exists')
      .uponReceiving('an edit of a published plan version')
      .withRequest('PATCH', fromProviderState(`${CAT}/versions/\${versionId}`, `${CAT}/versions/${EX_VERSION_ID}`), (b) => {
        b.headers(platformJson('catalog_manager')).jsonBody({ expected_content_checksum: fromProviderState('${checksum}', EX_CHECKSUM), list_price_minor: 2400 });
      })
      .willRespondWith(409, (b) => {
        b.jsonBody(catalogConflict('not_draft'));
      })
      .executeTest(async (mock) => {
        const res = await call(`${mock.url}${CAT}/versions/${EX_VERSION_ID}`, 'PATCH', platformJson('catalog_manager'), PATCH_BODY);
        expect(res.status).toBe(409);
        expect(errReason(res.body)).toBe('not_draft');
      });
  });

  it('read_only_auditor (no platform:catalog:draft) → 403', async () => {
    await provider
      .addInteraction()
      .given('platform operators are provisioned')
      .uponReceiving('a draft edit by a role without the draft scope')
      .withRequest('PATCH', `${CAT}/versions/${EX_VERSION_ID}`, (b) => {
        b.headers(platformJson('read_only_auditor')).jsonBody(PATCH_BODY);
      })
      .willRespondWith(403, (b) => {
        b.jsonBody(missingScope('platform:catalog:draft'));
      })
      .executeTest(async (mock) => {
        const res = await call(`${mock.url}${CAT}/versions/${EX_VERSION_ID}`, 'PATCH', platformJson('read_only_auditor'), PATCH_BODY);
        expect(res.status).toBe(403);
      });
  });
});

// ── the publish request the Catalog screen submits (CCP-A3 surface) ───────────

describe('platform-web → POST /platform/commercial/change-requests (PLAN_VERSION_PUBLISH, CCP-B2 screen)', () => {
  it('catalog_manager requests publishing a draft: a DRAFT change request on the Finance → Owner chain (201)', async () => {
    await provider
      .addInteraction()
      .given('a draft plan version exists')
      .uponReceiving('a publish request for a draft plan version by a catalog manager')
      .withRequest('POST', CR, (b) => {
        b.headers(platformJson('catalog_manager')).jsonBody({
          action_type: 'PLAN_VERSION_PUBLISH',
          payload: { plan_version_id: fromProviderState('${versionId}', EX_DRAFT_ID) },
          reason: 'Annual price review\n\nEvidence: Pricing review PR-2026-Q4',
          idempotency_key: 'pact-b2-publish-0001',
        });
      })
      .willRespondWith(201, (b) => {
        b.jsonBody({
          request: like({
            id: uuid('ccb20000-0000-7000-8000-0000000000e1'),
            action_type: 'PLAN_VERSION_PUBLISH',
            state: 'DRAFT',
            tenant_id: null,
            product_key: null,
            required_chain: { rule: 'FINANCE_THEN_OWNER', basis: like({}), steps: [like({ step_index: 0, role_key: 'finance_admin' }), like({ step_index: 1, role_key: 'platform_owner' })] },
            policy_version_id: POLICY_V1,
            requested_by: OP.catalog_manager,
          }),
          replayed: false,
        });
      })
      .executeTest(async (mock) => {
        const res = await call(`${mock.url}${CR}`, 'POST', platformJson('catalog_manager'), {
          action_type: 'PLAN_VERSION_PUBLISH',
          payload: { plan_version_id: EX_DRAFT_ID },
          reason: 'Annual price review\n\nEvidence: Pricing review PR-2026-Q4',
          idempotency_key: 'pact-b2-publish-0001',
        });
        expect(res.status).toBe(201);
      });
  });
});

// ── CCP PLAN_CREATE (catalog row 17): the "New plan" request on the change-request route ──
// Byte-aligned with catalogApi.requestPlanCreate (apps/platform-web/src/commercial/catalog/catalog-api.ts).

const NEW_PLAN = {
  plan_key: 'aramo-sign-pact-new-v1',
  product_key: 'sign',
  tenant_kind: 'BUSINESS',
  sales_model: 'SELF_SERVICE',
  name: 'Pact Starter',
  description: null,
  list_price_minor: 900,
  currency: 'USD',
  billing_interval: 'MONTH',
  commitment_months: null,
  eligibility: null,
  support_tier: 'BASIC',
  display_order: 50,
  allowances: [{ allowance_key: 'sign.envelopes', included_quantity: 50, unlimited: false, period: 'MONTHLY' }],
  allowance_windows: [],
  capacities: [],
  features: [
    { feature_key: 'sign.in_person_signing', enabled: false },
    { feature_key: 'sign.team_collaboration', enabled: true },
  ],
};

describe('platform-web → POST /platform/commercial/change-requests PLAN_CREATE (CCP PLAN_CREATE)', () => {
  it('catalog_manager requests a new plan (201, Finance → Owner, no tenant or product on the request)', async () => {
    const body = { action_type: 'PLAN_CREATE', payload: NEW_PLAN, reason: 'Entry tier\n\nEvidence: PRICING-2026-11', idempotency_key: 'pact-plan-create-0001' };
    await provider
      .addInteraction()
      .given('the Sign catalog holds its published v1 versions')
      .uponReceiving('a plan creation request by a catalog manager')
      .withRequest('POST', CR, (b) => {
        b.headers(platformJson('catalog_manager')).jsonBody(body);
      })
      .willRespondWith(201, (b) => {
        b.jsonBody({
          request: like({
            id: uuid('ccb20000-0000-7000-8000-0000000000e2'),
            action_type: 'PLAN_CREATE',
            state: 'DRAFT',
            tenant_id: null,
            product_key: null,
            required_chain: { rule: 'FINANCE_THEN_OWNER', basis: like({}), steps: [like({ step_index: 0, role_key: 'finance_admin' }), like({ step_index: 1, role_key: 'platform_owner' })] },
            policy_version_id: POLICY_V1,
            requested_by: OP.catalog_manager,
          }),
          replayed: false,
        });
      })
      .executeTest(async (mock) => {
        const res = await call(`${mock.url}${CR}`, 'POST', platformJson('catalog_manager'), body);
        expect(res.status).toBe(201);
      });
  });

  it('a taken plan key is refused (409 plan_key_taken)', async () => {
    const body = { action_type: 'PLAN_CREATE', payload: { ...NEW_PLAN, plan_key: 'aramo-sign-standard-business-v1' }, reason: 'Duplicate\n\nEvidence: none', idempotency_key: 'pact-plan-create-0002' };
    await provider
      .addInteraction()
      .given('the Sign catalog holds its published v1 versions')
      .uponReceiving('a plan creation request naming an existing plan key')
      .withRequest('POST', CR, (b) => {
        b.headers(platformJson('catalog_manager')).jsonBody(body);
      })
      .willRespondWith(409, (b) => {
        b.jsonBody(errorBody('COMMERCIAL_CHANGE_REQUEST_CONFLICT', like({ reason: 'plan_key_taken' })));
      })
      .executeTest(async (mock) => {
        const res = await call(`${mock.url}${CR}`, 'POST', platformJson('catalog_manager'), body);
        expect(res.status).toBe(409);
        expect(errReason(res.body)).toBe('plan_key_taken');
      });
  });

  it('a capability that is not available is refused (400 invalid_payload, PLAN_CREATE_FEATURE_NOT_AVAILABLE)', async () => {
    const body = {
      action_type: 'PLAN_CREATE',
      payload: { ...NEW_PLAN, plan_key: 'aramo-sign-pact-branding-v1', features: [{ feature_key: 'sign.branding', enabled: true }] },
      reason: 'Branding tier\n\nEvidence: none',
      idempotency_key: 'pact-plan-create-0003',
    };
    await provider
      .addInteraction()
      .given('the Sign catalog holds its published v1 versions')
      .uponReceiving('a plan creation request naming a capability that is not available')
      .withRequest('POST', CR, (b) => {
        b.headers(platformJson('catalog_manager')).jsonBody(body);
      })
      .willRespondWith(400, (b) => {
        b.jsonBody(errorBody('VALIDATION_ERROR', like({ reason: 'invalid_payload', codes: ['PLAN_CREATE_FEATURE_NOT_AVAILABLE'] })));
      })
      .executeTest(async (mock) => {
        const res = await call(`${mock.url}${CR}`, 'POST', platformJson('catalog_manager'), body);
        expect(res.status).toBe(400);
      });
  });
});

// ── PATCH /platform/commercial/catalog/plans/{planId} (PLAN-NAMES-1 Amendment A2) ─

describe('platform-web → PATCH /platform/commercial/catalog/plans/{planId} (PLAN-NAMES-1 A2)', () => {
  it('platform_owner renames a plan (200); the body carries the new name and the name the console read', async () => {
    await provider
      .addInteraction()
      .given('a plan exists')
      .uponReceiving('a plan rename by an owner')
      .withRequest('PATCH', fromProviderState(`${CAT}/plans/\${planId}`, `${CAT}/plans/${EX_PLAN_ID}`), (b) => {
        b.headers(platformJson('platform_owner')).jsonBody({ name: 'Business Pact', expected_name: fromProviderState('${planName}', 'Pact Plan 0001') });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ plan: { id: uuid(EX_PLAN_ID), key: like('pact-b2-plan-0001'), product_key: 'sign', name: 'Business Pact', status: like('ACTIVE'), sales_model: like('SELF_SERVICE'), sellable: boolean(false), display_order: integer(500) } });
      })
      .executeTest(async (mock) => {
        const res = await call(`${mock.url}${CAT}/plans/${EX_PLAN_ID}`, 'PATCH', platformJson('platform_owner'), { name: 'Business Pact', expected_name: 'Pact Plan 0001' });
        expect(res.status).toBe(200);
      });
  });
});

// ── gate refusals on every catalog route: super_admin and the tenant tier ─────

describe('platform-web → every catalog route refuses super_admin (403, no commercial scope)', () => {
  for (const r of GATE_ROUTES) {
    it(`${r.name} → 403 missing ${r.scope}`, async () => {
      const headers = r.body === undefined ? platformSession('super_admin') : platformJson('super_admin');
      await provider
        .addInteraction()
        .given('platform operators are provisioned')
        .uponReceiving(`${r.name} by super_admin`)
        .withRequest(r.method, r.path, (b) => {
          b.headers(headers);
          if (r.body !== undefined) b.jsonBody(r.body);
        })
        .willRespondWith(403, (b) => {
          b.jsonBody(missingScope(r.scope));
        })
        .executeTest(async (mock) => {
          const res = await call(`${mock.url}${r.path}`, r.method, headers, r.body);
          expect(res.status).toBe(403);
          expect(errCode(res.body)).toBe('INSUFFICIENT_PERMISSIONS');
        });
    });
  }
});

describe('platform-web → every catalog route refuses the tenant tier (403 tier tripwire)', () => {
  for (const r of GATE_ROUTES) {
    it(`${r.name} → 403 tenant_token_on_platform_route`, async () => {
      const headers = r.body === undefined ? TENANT_TIER : TENANT_TIER_JSON;
      await provider
        .addInteraction()
        .given('platform operators are provisioned')
        .uponReceiving(`${r.name} with a tenant-tier session`)
        .withRequest(r.method, r.path, (b) => {
          b.headers(headers);
          if (r.body !== undefined) b.jsonBody(r.body);
        })
        .willRespondWith(403, (b) => {
          b.jsonBody(TIER_REFUSED);
        })
        .executeTest(async (mock) => {
          const res = await call(`${mock.url}${r.path}`, r.method, headers, r.body);
          expect(res.status).toBe(403);
        });
    });
  }
});

// ── CCP Billing Products Directive v1.0 (LOCKED) §3.4 ─────────────────────────────

describe('platform-web → CCP Billing Products routes', () => {
  it('commercial_ops previews the billing prices of a version (200)', async () => {
    await provider
      .addInteraction()
      .given('a published plan version with a pinned subscription exists')
      .uponReceiving('a billing price preview by commercial ops')
      .withRequest('POST', fromProviderState(`${CAT}/versions/\${versionId}/billing-preview`, `${CAT}/versions/${EX_VERSION_ID}/billing-preview`), (b) => {
        b.headers(platformJson('commercial_ops'));
        b.jsonBody({ products: [] });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ channels: like([]) });
      })
      .executeTest(async (mock) => {
        const res = await call(`${mock.url}${CAT}/versions/${EX_VERSION_ID}/billing-preview`, 'POST', platformJson('commercial_ops'), { products: [] });
        expect(res.status).toBe(200);
      });
  });

  it('catalog_manager uploads a review screenshot that is not an iPhone size (422)', async () => {
    const body = { file_name: 'plans.png', content_type: 'image/png', content_base64: TINY_PNG };
    await provider
      .addInteraction()
      .given('a plan without a draft version exists')
      .uponReceiving('a review screenshot of the wrong size by a catalog manager')
      .withRequest('POST', fromProviderState(`${CAT}/plans/\${planId}/billing-assets/apple-review-screenshot`, `${CAT}/plans/${EX_PLAN_ID}/billing-assets/apple-review-screenshot`), (b) => {
        b.headers(platformJson('catalog_manager'));
        b.jsonBody(body);
      })
      .willRespondWith(422, (b) => {
        b.jsonBody({ error: { code: 'VALIDATION_ERROR', message: like('a review screenshot must be an iPhone screenshot size') } });
      })
      .executeTest(async (mock) => {
        const res = await call(`${mock.url}${CAT}/plans/${EX_PLAN_ID}/billing-assets/apple-review-screenshot`, 'POST', platformJson('catalog_manager'), body);
        expect(res.status).toBe(422);
        expect(errCode(res.body)).toBe('VALIDATION_ERROR');
      });
  });

  it('platform_owner retries an unknown sync (404)', async () => {
    await provider
      .addInteraction()
      .given('platform operators are provisioned')
      .uponReceiving('a retry of an unknown billing sync by the platform owner')
      .withRequest('POST', `${CAT}/billing-sync/${UNKNOWN_VERSION_ID}/retry`, (b) => {
        b.headers(platformSession('platform_owner'));
      })
      .willRespondWith(404, (b) => {
        b.jsonBody({ error: { code: 'NOT_FOUND', message: like('unknown sync job') } });
      })
      .executeTest(async (mock) => {
        const res = await call(`${mock.url}${CAT}/billing-sync/${UNKNOWN_VERSION_ID}/retry`, 'POST', platformSession('platform_owner'));
        expect(res.status).toBe(404);
      });
  });
});

describe('platform-web → CCP Billing Products routes (allowed)', () => {
  it('catalog_manager uploads an iPhone-size review screenshot (201)', async () => {
    const body = { file_name: 'plans.png', content_type: 'image/png', content_base64: pngB64(1290, 2796) };
    await provider
      .addInteraction()
      .given('a plan without a draft version exists')
      .uponReceiving('a review screenshot upload by a catalog manager')
      .withRequest('POST', fromProviderState(`${CAT}/plans/\${planId}/billing-assets/apple-review-screenshot`, `${CAT}/plans/${EX_PLAN_ID}/billing-assets/apple-review-screenshot`), (b) => {
        b.headers(platformJson('catalog_manager'));
        b.jsonBody(body);
      })
      .willRespondWith(201, (b) => {
        b.jsonBody({ id: uuid('ccb20000-0000-7000-8000-0000000000e1'), width: integer(1290), height: integer(2796), sha256: regex(/^[0-9a-f]{64}$/, 'a'.repeat(64)) });
      })
      .executeTest(async (mock) => {
        const res = await call(`${mock.url}${CAT}/plans/${EX_PLAN_ID}/billing-assets/apple-review-screenshot`, 'POST', platformJson('catalog_manager'), body);
        expect(res.status).toBe(201);
      });
  });

  it('platform_owner retries a sync that needs attention (204)', async () => {
    await provider
      .addInteraction()
      .given('a billing product sync needs attention')
      .uponReceiving('a retry of a billing sync that needs attention by the platform owner')
      .withRequest('POST', fromProviderState(`${CAT}/billing-sync/\${syncId}/retry`, `${CAT}/billing-sync/${UNKNOWN_VERSION_ID}/retry`), (b) => {
        b.headers(platformSession('platform_owner'));
      })
      .willRespondWith(204)
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${CAT}/billing-sync/${UNKNOWN_VERSION_ID}/retry`, { method: 'POST', headers: platformSession('platform_owner') });
        expect(res.status).toBe(204);
      });
  });
});

import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';
import {
  ORG_ACCOUNT_HOLDERS_PATH,
  ORG_ME_PATH,
  ORG_MEMBERSHIP_PATH,
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  ORG_TEAMS_PATH,
  ORG_TENANT_BY_ID_PATH,
  ORG_TENANT_BY_SLUG_PATH,
  ORG_TENANT_SEATS_PATH,
  ORG_TENANT_IDP_POLICY_PATH,
  ORG_TENANT_CAPABILITIES_PATH,
  ORG_TENANT_STATUS_PATH,
  ORG_TENANT_USERS_PATH,
  ORG_USER_BY_EMAIL_PATH,
  ORG_USER_BY_ID_PATH,
  ORG_USERS_BATCH_PATH,
  ORG_USERS_VERIFIED_BY_EMAIL_PATH,
  ORG_VISIBILITY_PATH,
  OrgIdentityDirectoryHttpClient,
  OrgVerifiedEmailHttpClient,
  OrgTenantCapabilitiesHttpClient,
  buildOrgVerifiedByEmailRequest,
  buildOrgDirectoryGet,
  buildOrgTenantStatusRequest,
  buildOrgUsersBatchRequest,
  isOrgTenantStatusV1,
  orgS2sBodyDigest,
  type OrgS2sProductCaller,
} from '@aramo/org-connections';

const { regex, like, integer } = MatchersV3;

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 / S2 — Pact `org-identity-reads`.
// The services other than org-service read users, tenants, memberships, the member roster, seats,
// visibility, teams, the profile view and the account holders through org-service's signed read
// contracts instead of the identity schema.
//
// Consumers (one describe per caller; each joins the caller's existing aramo-org-service pact file):
//   ats-service       users/by-id, users/batch, tenants/by-id, tenants/by-slug, memberships,
//                     tenants/users, visibility, teams, me, tenants/status (the write freeze)
//   sign-service      users/by-id, users/batch, users/by-email, tenants/by-id, memberships,
//                     tenants/users, tenants/seats, users/verified-by-email (S4b part 2, PO ruling
//                     2026-12-15: the verified-email lookup), tenants/capabilities (PO ruling 2026-12-15: the
//                     Sign API token plan check)
//   documents-service memberships (template authority)
//   platform-admin    account-holders (legal change notices) — a new pact file
// Provider: aramo-org-service (apps/org-service directory controllers behind OrgS2sRequestGuard;
// verified by pact/provider/src/verify-org.ts).
//
// Each test drives OrgIdentityDirectoryHttpClient itself (the request is the exact one it issues);
// the signature is dynamic, so the contract pins the header FORMAT and the provider re-signs the
// replayed request with its test key (sign-org-token precedent). Imports only the pure
// @aramo/org-connections contract.

const SECRET = 'pact-test-org-s2s-secret';
const TS_FORMAT = '^\\d{1,12}$';
const SIG_FORMAT = '^[A-Za-z0-9+/]{43}=$';
const UUID_FORMAT = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const ISO_FORMAT = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{3})?Z$';

// The tenant and people the provider state seeds (pact/provider/src/verify-org.ts).
export const ORG_DIRECTORY_PACT_IDS = {
  tenant: '11111111-1111-7111-8111-111111111111',
  slug: 'astre-pact',
  owner: '00000000-0000-7000-8000-0d1e00000001',
  report: '00000000-0000-7000-8000-0d1e00000002',
  ownerEmail: 'ada.directory@astre.example',
  team: '00000000-0000-7000-8000-0d1e00000031',
} as const;
const IDS = ORG_DIRECTORY_PACT_IDS;
const STATE = 'an organization directory with an owner, a report and a team exists';

const PACT_DIR = resolve(__dirname, '../../../pacts');
const pacts: Record<'ats' | 'sign' | 'documents' | 'platform', PactV4> = {
  ats: new PactV4({ consumer: 'ats-service', provider: 'aramo-org-service', dir: PACT_DIR, logLevel: 'warn' }),
  sign: new PactV4({ consumer: 'sign-service', provider: 'aramo-org-service', dir: PACT_DIR, logLevel: 'warn' }),
  documents: new PactV4({ consumer: 'documents-service', provider: 'aramo-org-service', dir: PACT_DIR, logLevel: 'warn' }),
  platform: new PactV4({ consumer: 'platform-admin', provider: 'aramo-org-service', dir: PACT_DIR, logLevel: 'warn' }),
};
const KEY_ENV: Record<'ats' | 'sign' | 'documents' | 'platform', string> = {
  ats: 'ORG_S2S_KEY_ATS',
  sign: 'ORG_S2S_KEY_SIGN',
  documents: 'ORG_S2S_KEY_DOCUMENTS',
  platform: 'ORG_S2S_KEY_PLATFORM',
};

function signedHeaders(headers: Record<string, string>, caller: OrgS2sProductCaller, json: boolean) {
  return {
    [ORG_S2S_CALLER_HEADER]: caller,
    [ORG_S2S_TIMESTAMP_HEADER]: regex(TS_FORMAT, headers[ORG_S2S_TIMESTAMP_HEADER] ?? ''),
    [ORG_S2S_SIGNATURE_HEADER]: regex(SIG_FORMAT, headers[ORG_S2S_SIGNATURE_HEADER] ?? ''),
    ...(json ? { 'content-type': 'application/json' } : {}),
  };
}

function getHeaders(caller: OrgS2sProductCaller, path: string, query: Record<string, string | number | null>) {
  const signed = buildOrgDirectoryGet({ baseUrl: 'http://org-service:3005', path, query, caller, secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
  return signedHeaders(signed.headers, caller, false);
}

function client(caller: 'ats' | 'sign' | 'documents' | 'platform', mockUrl: string): OrgIdentityDirectoryHttpClient {
  return new OrgIdentityDirectoryHttpClient({ caller, env: { ORG_SERVICE_URL: mockUrl, [KEY_ENV[caller]]: SECRET } as NodeJS.ProcessEnv, timeoutMs: 10_000 });
}

function stringQuery(query: Record<string, string | number | null>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(query)) if (v !== null) out[k] = String(v);
  return out;
}

// ── shapes (the seeded rows; types matched, the ids exact) ────────────────────────────────────────
const user = (id: string, email: string, display_name: string) => ({
  user_id: id,
  tenant_id: IDS.tenant,
  email: like(email),
  display_name: like(display_name),
  is_active: like(true),
  deactivated_at: null,
});
const tenantBody = {
  tenant_id: IDS.tenant,
  kind: regex('^(BUSINESS|PERSONAL)$', 'BUSINESS'),
  status: regex('^(PROVISIONED|ACTIVE|SUSPENDED|OFFBOARDING|CLOSED)$', 'PROVISIONED'),
  is_active: like(true),
  name: like('Astre Consulting'),
  display_name: like('Astre'),
  legal_name: like('Astre Consulting Services Inc.'),
  organization_name: like('Astre'),
  slug: like(IDS.slug),
  legal_hold: like(false),
  owner_user_id: regex(UUID_FORMAT, IDS.owner),
  profile: {
    address_line1: like('1 Main St'),
    address_line2: null,
    city: like('Iselin'),
    state_province: like('NJ'),
    postal_code: like('08830'),
    country_code: like('US'),
    primary_contact_email: like('ops@astre.example'),
  },
  created_at: regex(ISO_FORMAT, '2026-12-01T00:00:00.000Z'),
};
const membershipBody = {
  membership_id: regex(UUID_FORMAT, '00000000-0000-7000-8000-0d1e00000011'),
  user_id: IDS.owner,
  tenant_id: IDS.tenant,
  is_active: like(true),
  invite_status: like('ACTIVE'),
  deactivated_at: null,
  role_keys: like(['tenant_owner']),
  scopes: like([]),
};
const rosterBody = {
  tenant_id: IDS.tenant,
  items: like([
    {
      membership_id: regex(UUID_FORMAT, '00000000-0000-7000-8000-0d1e00000011'),
      user_id: regex(UUID_FORMAT, IDS.owner),
      tenant_id: IDS.tenant,
      is_active: like(true),
      invite_status: like('ACTIVE'),
      deactivated_at: null,
      role_keys: like(['tenant_owner']),
      email: like(IDS.ownerEmail),
      display_name: like('Ada Lovelace'),
    },
  ]),
  next_cursor: null,
};

async function readGet(
  caller: 'ats' | 'sign' | 'documents' | 'platform',
  description: string,
  path: string,
  query: Record<string, string | number | null>,
  body: unknown,
  run: (c: OrgIdentityDirectoryHttpClient) => Promise<void>,
  state = STATE,
  status = 200,
): Promise<void> {
  await pacts[caller]
    .addInteraction()
    .given(state)
    .uponReceiving(description)
    .withRequest('GET', path, (b) => {
      b.query(stringQuery(query)).headers(getHeaders(caller, path, query));
    })
    .willRespondWith(status, (b) => {
      b.jsonBody(body);
    })
    .executeTest(async (mock) => run(client(caller, mock.url)));
}

async function readBatch(caller: 'ats' | 'sign', run: (c: OrgIdentityDirectoryHttpClient) => Promise<void>): Promise<void> {
  const request = { tenant_id: IDS.tenant, user_ids: [IDS.owner, IDS.report] };
  const signed = buildOrgUsersBatchRequest({ baseUrl: 'http://org-service:3005', request, caller, secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
  await pacts[caller]
    .addInteraction()
    .given(STATE)
    .uponReceiving(`a users batch read from ${caller === 'ats' ? 'ats-service' : 'sign-service'}`)
    .withRequest('POST', ORG_USERS_BATCH_PATH, (b) => {
      b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: orgS2sBodyDigest(request) }).headers(signedHeaders(signed.headers, caller, true)).jsonBody(request);
    })
    .willRespondWith(200, (b) => {
      b.jsonBody({
        tenant_id: IDS.tenant,
        users: [user(IDS.owner, IDS.ownerEmail, 'Ada Lovelace'), user(IDS.report, 'grace.directory@astre.example', 'Grace Hopper')],
      });
    })
    .executeTest(async (mock) => run(client(caller, mock.url)));
}

const NOT_FOUND = (reason: string) => ({ error: { code: 'NOT_FOUND', details: { reason } } });

// ── ats-service ───────────────────────────────────────────────────────────────────────────────────
describe('ats-service → org identity reads (R-3)', () => {
  it('users/by-id: the recruiter named on a draft', async () => {
    const q = { tenant_id: IDS.tenant, user_id: IDS.owner };
    await readGet('ats', 'a user read from ats-service', ORG_USER_BY_ID_PATH, q, user(IDS.owner, IDS.ownerEmail, 'Ada Lovelace'), async (c) => {
      expect((await c.user(q))?.user_id).toBe(IDS.owner);
    });
  });

  it('users/batch: the names on a talent view', async () => {
    await readBatch('ats', async (c) => {
      expect((await c.users({ tenant_id: IDS.tenant, user_ids: [IDS.owner, IDS.report] })).map((u) => u.user_id).sort()).toEqual([IDS.owner, IDS.report]);
    });
  });

  it('tenants/by-id: the tenant named on a draft and on the portal', async () => {
    const q = { tenant_id: IDS.tenant };
    await readGet('ats', 'a tenant read from ats-service', ORG_TENANT_BY_ID_PATH, q, tenantBody, async (c) => {
      expect((await c.tenant(q))?.tenant_id).toBe(IDS.tenant);
    });
  });

  it('tenants/by-slug: the tenant an Indeed apply is addressed to', async () => {
    const q = { slug: IDS.slug };
    await readGet('ats', 'a tenant-by-slug read from ats-service', ORG_TENANT_BY_SLUG_PATH, q, tenantBody, async (c) => {
      expect((await c.tenantBySlug(q))?.tenant_id).toBe(IDS.tenant);
    });
  });

  it('tenants/by-slug: an unknown slug is not found', async () => {
    const q = { slug: 'no-such-tenant' };
    await readGet('ats', 'a tenant-by-slug read for an unknown slug from ats-service', ORG_TENANT_BY_SLUG_PATH, q, NOT_FOUND('tenant_not_found'), async (c) => {
      expect(await c.tenantBySlug(q)).toBeNull();
    }, STATE, 404);
  });

  it('memberships: a task assignee', async () => {
    const q = { tenant_id: IDS.tenant, user_id: IDS.owner };
    await readGet('ats', 'a membership read from ats-service', ORG_MEMBERSHIP_PATH, q, membershipBody, async (c) => {
      expect((await c.membership(q))?.is_active).toBe(true);
    });
  });

  it('tenants/users: the assignable roster', async () => {
    const q = { tenant_id: IDS.tenant, limit: 500 };
    await readGet('ats', 'a member roster read from ats-service', ORG_TENANT_USERS_PATH, q, rosterBody, async (c) => {
      expect((await c.tenantUsers({ tenant_id: IDS.tenant, cursor: null, limit: 500 })).next_cursor).toBeNull();
    });
  });

  it('visibility: the reports and teams a principal sees through', async () => {
    const q = { tenant_id: IDS.tenant, principal_id: IDS.owner, max_depth: 10 };
    await readGet(
      'ats',
      'a visibility read from ats-service',
      ORG_VISIBILITY_PATH,
      q,
      { tenant_id: IDS.tenant, principal_id: IDS.owner, report_user_ids: [IDS.report], team_ids: [IDS.team] },
      async (c) => {
        expect((await c.visibility(q)).report_user_ids).toEqual([IDS.report]);
      },
    );
  });

  it('teams: the tenant teams with their members', async () => {
    const q = { tenant_id: IDS.tenant };
    await readGet(
      'ats',
      'a teams read from ats-service',
      ORG_TEAMS_PATH,
      q,
      { tenant_id: IDS.tenant, teams: [{ team_id: IDS.team, name: like('Alpha Pod'), is_active: like(true), member_user_ids: [IDS.owner, IDS.report] }] },
      async (c) => {
        expect((await c.teams(q)).teams[0]?.member_user_ids).toContain(IDS.owner);
      },
    );
  });

  it('me: the signed-in profile view and product availability', async () => {
    const q = { tenant_id: IDS.tenant, principal_id: IDS.owner };
    await readGet(
      'ats',
      'a profile view read from ats-service',
      ORG_ME_PATH,
      q,
      {
        tenant_id: IDS.tenant,
        principal_id: IDS.owner,
        me: {
          user: { display_name: like('Ada Lovelace'), email: like(IDS.ownerEmail) },
          roles: like(['tenant_owner']),
          tenant: { display_name: like('Astre'), status: like('PROVISIONED') },
        },
        products: { tenant_id: IDS.tenant, products: like([]) },
      },
      async (c) => {
        expect((await c.me(q)).me).not.toBeNull();
      },
    );
  });

  it('tenants/status: the write-freeze lifecycle read', async () => {
    const signed = buildOrgTenantStatusRequest({ baseUrl: 'http://org-service:3005', tenant_id: IDS.tenant, caller: 'ats', secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
    await pacts.ats
      .addInteraction()
      .given(STATE)
      .uponReceiving('a tenant-status read from ats-service (write freeze)')
      .withRequest('GET', ORG_TENANT_STATUS_PATH, (b) => {
        b.query({ tenant_id: IDS.tenant }).headers(signedHeaders(signed.headers, 'ats', false));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          tenant_id: IDS.tenant,
          kind: regex('^(BUSINESS|PERSONAL)$', 'BUSINESS'),
          status: regex('^(PROVISIONED|ACTIVE|SUSPENDED|OFFBOARDING|CLOSED)$', 'PROVISIONED'),
          is_active: like(true),
        });
      })
      .executeTest(async (mock) => {
        const req = buildOrgTenantStatusRequest({ baseUrl: mock.url, tenant_id: IDS.tenant, caller: 'ats', secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
        const res = await fetch(req.url, { method: req.method, headers: req.headers });
        expect(res.status).toBe(200);
        expect(isOrgTenantStatusV1(await res.json())).toBe(true);
      });
  });
});

// ── sign-service ──────────────────────────────────────────────────────────────────────────────────
describe('sign-service → org identity reads (R-3)', () => {
  it('users/by-id: a sender', async () => {
    const q = { tenant_id: IDS.tenant, user_id: IDS.owner };
    await readGet('sign', 'a user read from sign-service', ORG_USER_BY_ID_PATH, q, user(IDS.owner, IDS.ownerEmail, 'Ada Lovelace'), async (c) => {
      expect((await c.user(q))?.email).toBe(IDS.ownerEmail);
    });
  });

  it('users/by-id: a user of another tenant is not found', async () => {
    const q = { tenant_id: IDS.tenant, user_id: '00000000-0000-7000-8000-0d1e000000ff' };
    await readGet('sign', 'a user read for a user not on record from sign-service', ORG_USER_BY_ID_PATH, q, NOT_FOUND('user_not_found'), async (c) => {
      expect(await c.user(q)).toBeNull();
    }, STATE, 404);
  });

  it('users/batch: the senders on an envelope list', async () => {
    await readBatch('sign', async (c) => {
      expect(await c.users({ tenant_id: IDS.tenant, user_ids: [IDS.owner, IDS.report] })).toHaveLength(2);
    });
  });

  it('users/by-email: a signer by address', async () => {
    const q = { tenant_id: IDS.tenant, email: IDS.ownerEmail };
    // DV-4 narrowed per PO ruling 2026-12-15 — the answer is { user_id, is_active } only.
    await readGet('sign', 'a user-by-email read from sign-service', ORG_USER_BY_EMAIL_PATH, q, { user_id: IDS.owner, is_active: true }, async (c) => {
      expect(await c.userByEmail(q)).toEqual({ user_id: IDS.owner, is_active: true });
    });
  });

  // S4b part 2 — PO ruling 2026-12-15 (the verified-email lookup): the ONE active account that owns and has
  // proven the email (the provider's auth-service link evidence is a fixed fake naming the owner).
  it('users/verified-by-email: the one account that proved an email', async () => {
    const body = { email: IDS.ownerEmail, request_id: 'pact-verified-email' };
    const signed = buildOrgVerifiedByEmailRequest({ baseUrl: 'http://org-service:3005', body, secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
    await pacts.sign
      .addInteraction()
      .given(STATE)
      .uponReceiving('a verified-email lookup from sign-service')
      .withRequest('POST', ORG_USERS_VERIFIED_BY_EMAIL_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: orgS2sBodyDigest(body) }).headers(signedHeaders(signed.headers, 'sign', true)).jsonBody(body);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ match: { user_id: IDS.owner, tenant_id: IDS.tenant } });
      })
      .executeTest(async (mock) => {
        const c = new OrgVerifiedEmailHttpClient({ env: { ORG_SERVICE_URL: mock.url, [KEY_ENV.sign]: SECRET } as NodeJS.ProcessEnv, timeoutMs: 10_000 });
        expect(await c.verifiedUserByEmail(body)).toEqual({ match: { user_id: IDS.owner, tenant_id: IDS.tenant } });
      });
  });

  it('tenants/by-id: the sending organization', async () => {
    const q = { tenant_id: IDS.tenant };
    // D-7(b) R-3 billing_country? + domain_authoritative (SU-DV-2): Sign's checkout routing country and domain gate.
    const signTenantBody = { ...tenantBody, billing_country: like('US'), domain_authoritative: like(false) };
    await readGet('sign', 'a tenant read from sign-service', ORG_TENANT_BY_ID_PATH, q, signTenantBody, async (c) => {
      const t = await c.tenant(q);
      expect(t?.owner_user_id).toBe(IDS.owner);
      expect(t?.billing_country).toBe('US');
      expect(t?.domain_authoritative).toBe(false);
    });
  });

  it('memberships: a sender role check', async () => {
    const q = { tenant_id: IDS.tenant, user_id: IDS.owner };
    await readGet('sign', 'a membership read from sign-service', ORG_MEMBERSHIP_PATH, q, membershipBody, async (c) => {
      expect((await c.membership(q))?.role_keys).toContain('tenant_owner');
    });
  });

  it('tenants/users: the Sign team roster', async () => {
    const q = { tenant_id: IDS.tenant, limit: 500 };
    await readGet('sign', 'a member roster read from sign-service', ORG_TENANT_USERS_PATH, q, rosterBody, async (c) => {
      expect((await c.tenantUsers({ tenant_id: IDS.tenant, cursor: null, limit: 500 })).items.length).toBeGreaterThan(0);
    });
  });

  it('tenants/seats: the used Sign seats', async () => {
    const q = { tenant_id: IDS.tenant, product: 'sign' };
    await readGet('sign', 'a seats read from sign-service', ORG_TENANT_SEATS_PATH, q, { tenant_id: IDS.tenant, product: 'sign', used: integer(0) }, async (c) => {
      expect(typeof (await c.seats({ tenant_id: IDS.tenant, product: 'sign' })).used).toBe('number');
    });
  });

  it('tenants/idp-policy: the sign-in provider policy of a tenant', async () => {
    const q = { tenant_id: IDS.tenant };
    await readGet('sign', 'an idp-policy read from sign-service', ORG_TENANT_IDP_POLICY_PATH, q, { tenant_id: IDS.tenant, enforced: like(false), pin: null }, async (c) => {
      expect((await c.idpPolicy({ tenant_id: IDS.tenant })).tenant_id).toBe(IDS.tenant);
    });
  });

  // PO ruling 2026-12-15 — the Sign API / MCP token plan check (a token has no user): the tenant's granted,
  // non-revoked capabilities.
  it('tenants/capabilities: the plan check of a Sign API token', async () => {
    const q = { tenant_id: IDS.tenant };
    await pacts.sign
      .addInteraction()
      .given(STATE)
      .uponReceiving('a tenant capabilities read from sign-service')
      .withRequest('GET', ORG_TENANT_CAPABILITIES_PATH, (b) => {
        b.query(stringQuery(q)).headers(getHeaders('sign', ORG_TENANT_CAPABILITIES_PATH, q));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ tenant_id: IDS.tenant, capabilities: ['core', 'sign'] });
      })
      .executeTest(async (mock) => {
        const c = new OrgTenantCapabilitiesHttpClient({ env: { ORG_SERVICE_URL: mock.url, [KEY_ENV.sign]: SECRET } as NodeJS.ProcessEnv, timeoutMs: 10_000 });
        expect([...(await c.capabilities(IDS.tenant))]).toEqual(['core', 'sign']);
      });
  });
});

// ── documents-service ─────────────────────────────────────────────────────────────────────────────
describe('documents-service → org identity reads (R-3)', () => {
  it('memberships: the Studio template authority (role keys + scopes)', async () => {
    const q = { tenant_id: IDS.tenant, user_id: IDS.owner };
    await readGet('documents', 'a membership read from documents-service', ORG_MEMBERSHIP_PATH, q, membershipBody, async (c) => {
      expect(Array.isArray((await c.membership(q))?.scopes)).toBe(true);
    });
  });
});

// ── platform-admin ────────────────────────────────────────────────────────────────────────────────
describe('platform-admin → org identity reads (R-3)', () => {
  it('account-holders: the legal change notice audience', async () => {
    const q = { audience: 'ALL', limit: 1000 };
    await readGet(
      'platform',
      'an account-holders page read from platform-admin',
      ORG_ACCOUNT_HOLDERS_PATH,
      q,
      {
        items: like([{ user_id: regex(UUID_FORMAT, IDS.owner), tenant_id: regex(UUID_FORMAT, IDS.tenant), email: like(IDS.ownerEmail), tenant_kind: like('BUSINESS') }]),
        next_after_user_id: null,
      },
      async (c) => {
        expect((await c.accountHolders({ audience: 'ALL', after_user_id: null, limit: 1000 })).next_after_user_id).toBeNull();
      },
    );
  });
});

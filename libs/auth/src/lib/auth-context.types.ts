// Consumer types per API Contracts Phase 1 §1 — the external surfaces the
// program serves. Closed enum.
//
// AUTHZ-2 (DDR D1/D3 + Lead ruling 3): `platform` is the 4th consumer_type,
// for the platform-tier surface (apps/platform-admin). The platform tier
// authenticates via the SAME /auth/{consumer} pipeline (PKCE/JWKS/refresh
// reused — no second auth stack) but against a SEPARATE Cognito user pool
// (Lead ruling 4 — A1; the identity-store boundary IS the separation, not a
// code-level group check). The platform JWT carries tenant_id =
// PLATFORM_TENANT_SENTINEL and consumer_type='platform' + platform:* scopes;
// the DDR §13.1 tripwire is the consumer_type check at tenant guards (a
// platform token never satisfies a tenant guard; a tenant token never
// satisfies a platform guard).
// PX-V1 PX-3 — `sign` is the E-Sign SENDER product consumer (esign.aramo.ai).
// A distinct product identity on the SHARED Aramo identity substrate; it is NOT
// an ATS consumer and carries only esign:* scopes via esign_* roles.
// D-ORG (Lead disposition 2026-10-17, R2 / §3.C): `org` — the SIXTH consumer, the
// product-neutral ORGANIZATION credential (App Home + Organization Administration).
// Maps to the `core` capability at mint/refresh and carries ONLY the organization
// scope namespace (ORG_ADMIN_SCOPE_KEYS ∩ held) — never ats/esign/platform scopes.
export const CONSUMER_TYPES = ['recruiter', 'portal', 'ingestion', 'platform', 'sign', 'org'] as const;
export type ConsumerType = (typeof CONSUMER_TYPES)[number];

// AUTHZ-2: the sentinel tenant_id stamped on every platform JWT. Backed by a
// seed-only identity.Tenant row (name='Aramo Platform'). The sentinel preserves
// the closed JWT contract (AuthContext.tenant_id stays required string) while
// keeping the platform-tier physically distinct: the DDR §13.1 tripwire fires
// at the consumer_type check, not at tenant_id presence. Apps/tenant routes
// MUST reject tokens whose consumer_type === 'platform' regardless of scopes.
export const PLATFORM_TENANT_SENTINEL_ID =
  '01900000-0000-7000-8000-000000000100' as const;

// Actor kinds per PR-8.0b directive §5 — the three principal kinds the JWT
// subject can represent. Closed enum; values mirror identity-audit
// ACTOR_TYPES. Missing or out-of-set claim → INVALID_TOKEN.
export const ACTOR_KINDS = ['system', 'service_account', 'user'] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

export interface AuthContext {
  // JWT subject — the authenticated principal (user id or service id).
  sub: string;
  consumer_type: ConsumerType;
  actor_kind: ActorKind;
  tenant_id: string;
  scopes: string[];
  iat: number;
  exp: number;
  // Optional site axis (PR-A1a Ruling 5): when present, the token is
  // scoped to a single site within the tenant; when absent, the token
  // is tenant-wide. Read by libs/authorization RolesGuard for routes
  // decorated with @RequireSiteMatch. AuthN behavior unchanged — the
  // claim is propagated verbatim, not validated against any catalog.
  site_id?: string;
  // AUTH-SIGNIN-1 Amendment M-A1 §3.6/§3.7 — the native-client security context.
  // Present ONLY on a token minted by the native exchange (Aramo Sign mobile):
  // `client` is the literal 'native' and `dsid` the server-owned device session
  // id. Absent on every browser token (the browser AuthContext shape is
  // unchanged). Resource guards treat a native token as the `sign` consumer with
  // no browser-host assertion and may record this context in audit.
  client?: NativeClientKind;
  dsid?: string;
  // COMMERCE-OWNER-1 R-4 — the tenant's plan capabilities as resolved server-side for THIS request
  // (consumer `sign` only; EffectiveAuthorizationResolution.capabilities). Never read from the token;
  // EntitlementGuard uses it instead of a second plan read. Absent ⇒ the guard reads for itself.
  resolved_capabilities?: string[];
}

// M-A1 — the closed set of non-browser client kinds a token may declare.
export const NATIVE_CLIENT_KINDS = ['native'] as const;
export type NativeClientKind = (typeof NATIVE_CLIENT_KINDS)[number];

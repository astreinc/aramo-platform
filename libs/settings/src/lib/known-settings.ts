// Settings S2 — the closed-set known-keys registry.
//
// `KNOWN_SETTINGS` is the single source of truth for every valid setting key,
// its TypeScript value type, its code-defined default, and (S2 onward) its
// per-key value validator. The parametric `TenantSettingService.get<K>` /
// `set<K>(tenant, key, value)` project per-key types back from the JSONB
// column, recovering pattern-(A) discrete-column type safety in code without
// the schema cost.
//
// S1 shipped the registry EMPTY (Gate-5 Ruling 1 — the MINIMAL foundation).
// S2 lights up the FIRST entry: `compensation.display_default` (the
// pricing-model display picker; the comp v1.1 forward-link).
//
// Adding a known-key (S3 onward) is intentionally low-ceremony — register a
// `SettingDefinition` here with its key, type, default, AND validator and
// the typed-accessor + default-fallback + write-path pick it up. No migration
// per setting (the pattern-B win — discrete columns would require one schema
// change per known-key).
//
// Unknown keys are a COMPILE error. `TenantSettingService.get<K>` /
// `set<K>` take `K extends KnownSettingKey`; misspelling 'foo' fails at the
// type level rather than silently falling back to undefined at runtime. The
// runtime guard `isKnownSettingKey` enforces the same closed-set at the
// controller boundary where a raw URL/body string crosses in.

// A per-key definition: ties a key string-literal to its runtime type via
// `T`, its code-defined default, and (S2 PRECEDENT) its value validator.
//
// The default is returned by `TenantSettingService.get` when no row exists
// for (tenant, key) — the import-config TODO-consumer pattern (env-or-default),
// generalized.
//
// The validator is a TypeScript type-predicate. `set<K>` invokes it at the
// service boundary; the controller invokes it at the request boundary
// (before calling `set<K>`) so bad values surface as VALIDATION_ERROR
// without touching the DB. THIS IS THE PRECEDENT for S3/S4/S6+ keys: every
// future SettingDefinition declares its own `validate` co-located with the
// type + default — the registry stays the single source of truth.
//
// Rule-of-three deferral: S2 lands exactly ONE validator (an explicit
// 3-arm enum check). When S3+ introduce more validators of the same shape
// (enum-from-a-closed-set), a `makeEnumValidator(values)` helper may be
// extracted; introducing it at S2 would speculate the future shape.
export interface SettingDefinition<T> {
  readonly key: string;
  readonly default: T;
  readonly validate: (value: unknown) => value is T;
  // INTERNAL keys are valid + writable (the S2 PUT validates against them) but
  // are EXCLUDED from the tenant-admin materialized view (getAll / GET
  // /v1/tenant/settings). Used for config a non-admin surface owns — e.g. the
  // recruiter-metrics goals — that should not appear in the tenant settings UI.
  readonly internal?: boolean;
}

// `compensation.display_default` — the FIRST registered key (S2).
//
// Picks which GRANTED compensation view renders by DEFAULT on a freshly-
// loaded surface (recruiter dashboards, talent profile views, etc.).
// The 3 values mirror the D5 compensation:view:* scope axes:
//   - 'spread'   → the rate min/max view (recruiter baseline)
//   - 'markup'   → the bill-rate view (AM derivation surface)
//   - 'both'     → render both views side-by-side (the PO-chosen default)
//
// DISPLAY-ONLY. This setting does NOT change D5 field masking — the actor
// must still HOLD the corresponding `compensation:view:*` scope to see
// either view. If the picked default is a view the actor cannot see, the
// surface falls back to whatever views the actor IS granted (graceful;
// the picker never grants extra visibility).
//
// The PO ruling at Gate-5: `both` is the out-of-box default — give every
// recruiter the full picture and let those who prefer a single-view
// workflow narrow it via the tenant-console picker (S5).
//
// The closed-set enforcement chain (the S2 PRECEDENT):
//   1. typed accessor on `set<'compensation.display_default'>` constrains
//      `value` to `CompensationDisplayDefault` at COMPILE time
//   2. the validator predicate (this one) re-checks at RUNTIME — guards
//      against (a) raw HTTP bodies + (b) any future caller that bypasses
//      the parametric type by casting
//   3. the controller boundary calls the predicate BEFORE `set<K>` so a
//      bad value never reaches the DB (VALIDATION_ERROR at 400; details
//      carry the allowed-set so callers can self-correct)
export type CompensationDisplayDefault = 'spread' | 'markup' | 'both';

const COMPENSATION_DISPLAY_DEFAULT_VALUES: readonly CompensationDisplayDefault[] =
  Object.freeze(['spread', 'markup', 'both']);

// The runtime validator co-located with the key — the S2 PRECEDENT.
// Exported so the controller can introspect the allowed-set when shaping
// the VALIDATION_ERROR `details` (rather than re-declaring the closed
// list at the boundary).
export function isCompensationDisplayDefault(
  value: unknown,
): value is CompensationDisplayDefault {
  return (
    typeof value === 'string' &&
    (COMPENSATION_DISPLAY_DEFAULT_VALUES as readonly string[]).includes(value)
  );
}

// `audit.financials_enabled` — the SECOND registered key (S4).
//
// Boolean toggle that enables the tenant's compliance-tier
// "Auditor with Financials" grant. When TRUE, a tenant_admin may assign
// the seeded `auditor_with_financials` role (compliance reads + the
// see-all compensation:view:* set) to a tenant user via the S3b
// PATCH /v1/tenant/users/:user_id/roles surface. When FALSE (the
// out-of-box default), the role-assign path rejects any grant of
// `auditor_with_financials` with VALIDATION_ERROR
// (details.reason='financials_audit_not_enabled') — the S4 GATE,
// enforced by `TenantUserLifecycleService.assignTenantUserRoles`.
//
// DEFAULT FALSE (the PO ruling at S4 Gate-5): tenants opt IN to the
// financial-auditor grant; the role's see-all-comp visibility is a
// deliberate disclosure that should be explicit, not silent. The
// toggle's WRITE path is the existing S2 PUT /v1/tenant/settings/:key
// — no new endpoint (Path B's "almost no new code" property; the S4
// proofs cover the toggle flip via the same PUT the S2 precedent
// exercises).
//
// NARROW GATE (the PO ruling): assigning ANY OTHER role-set is
// UNAFFECTED by this setting. The precondition reads the toggle only
// when the requested role-keys contain the literal
// `auditor_with_financials` — recruiter / account_manager / etc. flow
// through unchanged. The grant rejection is a separate `details.reason`
// from D5 (`financials_audit_not_enabled` vs. `invertible_role_union`)
// so callers can distinguish a policy-precondition failure from an
// integrity-boundary failure.
//
// DISPLAY-ONLY NOTHING: unlike compensation.display_default (which
// changes a render default but never grants), this setting GATES a
// grant. A future S5 tenant-console UI surfaces it with the explicit
// label "Enable financial-auditor grant" + the named consequence.

export function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

// metrics.goals — the tenant-default KPI targets for the My Desk goal-progress
// bars. A flat map of metric-key → positive target (e.g. submittals/week). The
// keys are validated loosely here (libs/settings is a leaf — it must not import
// @aramo/reporting's RecruiterMetricKey union, which would form a cycle); the
// reporting service picks out the keys it knows. Every value must be a finite
// positive number.
export type MetricGoalMap = Record<string, number>;

export function isMetricGoalMap(value: unknown): value is MetricGoalMap {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  return Object.values(value as Record<string, unknown>).every(
    (n) => typeof n === 'number' && Number.isFinite(n) && n > 0,
  );
}

// `llm.active_provider` — TENANT-LLM-2. The tenant's active governed-LLM
// provider (BYO multi-provider). ONE provider is active at a time; every
// governed model call routes to the tenant's selected provider adapter, with
// its own per-tenant credential custody and no cross-provider/cross-tenant
// fallback.
//
// The closed set is the WIRED providers ONLY (§4.5 no-dead-knobs): a provider
// is a valid value here EXACTLY when its adapter is shipped. Phase A ships
// Anthropic + OpenAI; Azure/Gemini/Bedrock are NOT valid values until their
// adapters land (their UI renders "coming soon", not selectable). The validator
// is the write-boundary enforcement — a `PUT` of an unwired provider fails
// VALIDATION_ERROR before it reaches the DB.
//
// DEFAULT 'anthropic' — backward-compatible: every existing tenant keeps
// resolving to the Anthropic adapter (the pre-TENANT-LLM-2 behaviour) until it
// explicitly selects another provider. Read into libs/ai-draft via a small
// resolver PORT (apps/ats-service provides the settings-backed implementation) so
// ai-draft does not import @aramo/settings (no lib→lib nx edge). Selecting a
// provider does NOT delete other providers' stored keys (kept in custody until
// cleared) and does NOT require that provider's key to be present — a tenant
// with the active provider unconfigured degrades to the governed
// "not configured" state (never a fallback).
export type LlmActiveProvider = 'anthropic' | 'openai';

const LLM_ACTIVE_PROVIDER_VALUES: readonly LlmActiveProvider[] = Object.freeze([
  'anthropic',
  'openai',
]);

// Exported so the admin controller can introspect the wired-set for the
// VALIDATION_ERROR `details.allowed` (rather than re-declaring the list).
export function isLlmActiveProvider(value: unknown): value is LlmActiveProvider {
  return (
    typeof value === 'string' &&
    (LLM_ACTIVE_PROVIDER_VALUES as readonly string[]).includes(value)
  );
}

// `embedding.active_provider` — Enterprise Search GS-2. The tenant's active EMBEDDING provider,
// DELIBERATELY SEPARATE from `llm.active_provider` (an embedding capability is not the chat
// capability — never inferred from it). Closed WIRED set (§4.5 no-dead-knobs): Phase A ships
// OpenAI only (Anthropic has no embedding API). DEFAULT 'openai'. Declared here (structurally
// identical to ai-draft's EmbeddingProvider) to keep settings a leaf — the app-side
// ActiveEmbeddingProviderResolver bridges it into ai-draft. A tenant with no OpenAI key degrades
// to semantic-unavailable (enterprise search still works on exact + lexical) — never a fallback.
export type EmbeddingActiveProvider = 'openai';

const EMBEDDING_ACTIVE_PROVIDER_VALUES: readonly EmbeddingActiveProvider[] = Object.freeze([
  'openai',
]);

export function isEmbeddingActiveProvider(value: unknown): value is EmbeddingActiveProvider {
  return (
    typeof value === 'string' &&
    (EMBEDDING_ACTIVE_PROVIDER_VALUES as readonly string[]).includes(value)
  );
}

// The closed-set registry. S2 lights up the first key; S3+ register
// additional keys here with NO migration (the pattern-B win).
//
// `as const` preserves the key as a string-literal type so `KnownSettingKey`
// below is the precise union.
export const KNOWN_SETTINGS = {
  'compensation.display_default': {
    key: 'compensation.display_default',
    default: 'both' as CompensationDisplayDefault,
    validate: isCompensationDisplayDefault,
  },
  'audit.financials_enabled': {
    key: 'audit.financials_enabled',
    default: false,
    validate: isBoolean,
  },
  // Tenant-default KPI targets (My Desk goal-progress bars). The out-of-box
  // default ships real targets so the bars render for every tenant; a tenant
  // overrides via the existing S2 PUT /v1/tenant/settings/:key path (no new
  // endpoint, no migration — the pattern-B win). avg_time_to_submit has no
  // count-target (a ceiling, not an accumulation — the FE omits its pace bar).
  'metrics.goals': {
    key: 'metrics.goals',
    default: {
      submittals_weekly: 10,
      placements_monthly: 3,
    } as MetricGoalMap,
    validate: isMetricGoalMap,
    // Recruiter-metrics config — NOT a tenant-admin setting. Excluded from the
    // settings materialized view (the recruiter desk reads it directly).
    internal: true,
  },
  // TENANT-LLM-2 — the tenant's active governed-LLM provider (see the type
  // definition above). INTERNAL: the LLM/AI admin surface owns select/read
  // (GET/PUT /v1/integrations/llm/active-provider), so it is excluded from the
  // generic tenant-settings materialized view — but it is a first-class
  // KnownSetting (typed accessor + validator + no migration), read by the
  // ai-draft resolver port and written by the admin path.
  'llm.active_provider': {
    key: 'llm.active_provider',
    default: 'anthropic' as LlmActiveProvider,
    validate: isLlmActiveProvider,
    internal: true,
  },
  // Enterprise Search GS-2 — the tenant's active EMBEDDING provider (see the type definition
  // above). SEPARATE selector from llm.active_provider. INTERNAL: owned by the embedding/search
  // substrate, excluded from the generic tenant-settings materialized view; read by the app-side
  // ActiveEmbeddingProviderResolver. Default 'openai'; no migration (pattern-B).
  'embedding.active_provider': {
    key: 'embedding.active_provider',
    default: 'openai' as EmbeddingActiveProvider,
    validate: isEmbeddingActiveProvider,
    internal: true,
  },
} as const satisfies Record<string, SettingDefinition<unknown>>;

// The union of every registered key. As of S2: the single
// `compensation.display_default` literal. Callers of
// `TenantSettingService.get<K>` / `set<K>` are constrained to this union —
// unknown keys fail to compile.
export type KnownSettingKey = keyof typeof KNOWN_SETTINGS;

// The value type for a specific known-key. Used by `get<K>` / `set<K>` so
// the call-site sees the precise per-key value type, not `unknown`.
export type SettingValueOf<K extends KnownSettingKey> =
  (typeof KNOWN_SETTINGS)[K] extends SettingDefinition<infer V> ? V : never;

// The list of registered keys (snapshot of `KNOWN_SETTINGS` keys). Used by
// `TenantSettingService.getAll` to materialize the full per-tenant settings
// view — every known-key gets its row-value-or-default; unknown DB rows
// are filtered out (forward-compatible: a row for a future-known-key
// written by a later version remains harmless to an older reader).
export const KNOWN_SETTING_KEYS: readonly KnownSettingKey[] =
  Object.freeze(Object.keys(KNOWN_SETTINGS) as KnownSettingKey[]);

// Type-narrowing guard for runtime-string -> KnownSettingKey. Exercised at
// the controller boundary on the `PUT /v1/tenant/settings/:key` path
// parameter — an unknown URL-key fails the predicate and surfaces as
// VALIDATION_ERROR (400) BEFORE `set<K>` is invoked. The closed-set-at-
// write security property: only registered keys reach the service.
export function isKnownSettingKey(value: unknown): value is KnownSettingKey {
  return (
    typeof value === 'string' &&
    (KNOWN_SETTING_KEYS as readonly string[]).includes(value)
  );
}

// Commercial Plans Amendment A1 review — a plan's ENTITLEMENT (what the
// catalog says the plan includes) is kept apart from the capability's LAUNCH
// AVAILABILITY (whether it is built and operational). The catalog keeps the
// approved entitlements; anything not available is never advertised as
// delivered. Moving a key to AVAILABLE is a governed change made when the
// capability ships.

export type FeatureAvailability = 'AVAILABLE' | 'NOT_AVAILABLE';

export const FEATURE_AVAILABILITY: Readonly<Record<string, FeatureAvailability>> = {
  // Sending envelopes for signature (the Sign engine).
  'sign.envelopes': 'AVAILABLE',
  // Per-tenant storage allocation (enforced at upload).
  'sign.storage_bytes': 'AVAILABLE',
  // Shared organization workspace: several users with Sign roles see and act on
  // the organization's envelopes (PX-1 business workspace, role-based access).
  'sign.team_collaboration': 'AVAILABLE',
  // Aramo-Sign-Unified-Product-Amendment-M-A5 §3.7 — hosted (in-person) signing.
  // Available wherever Sign sending is available unless the PO restricts it.
  'sign.in_person_signing': 'AVAILABLE',
  // Feature-Parity §1.1 + Amendment A2 — templates adopted from platform defaults. AVAILABLE:
  // PO authorization (R-8) 2026-11-01. Entitlement: any paid plan (Standard included as coded).
  'sign.templates': 'AVAILABLE',
  // Aramo-Sign-Forms-1-Directive-v1_0-LOCKED — published forms. Built dark (F-D7): flipping it to
  // AVAILABLE is a PO authorization (R-8 pattern), never made in code review. A response is one
  // envelope (F-D2): the plan's `sign.forms` allowance rows are not read (F-D6).
  // AVAILABLE: PO authorization (F-D7) 2026-12-17.
  'sign.forms': 'AVAILABLE',
  // Not built: no AI summary exists for Sign.
  'sign.ai_assist_summary': 'NOT_AVAILABLE',
  'sign.advanced_analytics': 'NOT_AVAILABLE',
  // Aramo-Sign-Feature-Parity-Program-Directive v1.0 (LOCKED) §1.13 — basic reports (volume,
  // turnaround, completion rate, by sender / template, CSV and envelope audit export). Built
  // dark: flipping it to AVAILABLE is a PO authorization (R-8), never made in code review.
  // AVAILABLE: PO authorization (R-8) 2026-11-01.
  'sign.reports': 'AVAILABLE',
  'sign.custom_domain': 'NOT_AVAILABLE',
  // Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §1.10 — per-organization branding
  // (logo, colours, sender display name on signing pages, emails and the certificate). Built
  // DARK: flipping it to AVAILABLE is a separate PO authorization (R-8).
  'sign.branding': 'NOT_AVAILABLE',
  // Aramo Sign Feature-Parity §1.21 — organization-defined Sign roles (Professional,
  // Enterprise). Built DARK: every custom-role route refuses with ESIGN_FEATURE_NOT_AVAILABLE
  // until the PO authorizes the flip (R-8).
  'sign.custom_roles': 'NOT_AVAILABLE',
  // Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §1.18 — RFC 3161 trusted
  // timestamps. Built dark: sign-service binds a TSA only when this is AVAILABLE and
  // SIGN_TSA_URL is set. Flipping it is a PO decision (R-8), after the TSA contract (D-3).
  'sign.trusted_timestamp': 'NOT_AVAILABLE',
  // Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED (2bd74ca5) §1.17 / §1.9 — built
  // dark (R-8): witness signing and delegate signing (Business and up), and the
  // per-recipient access code (every plan, including Free). Moving any of them to
  // AVAILABLE is a separate PO authorization.
  'sign.witness_signing': 'NOT_AVAILABLE',
  // delegate_signing AVAILABLE: PO authorization (R-8) 2026-11-17 (UAT SIG-07) — Business
  // tenants only (the sender context and the update route keep the Business check).
  'sign.delegate_signing': 'AVAILABLE',
  // correct_envelope AVAILABLE: SIGN-CORRECT-1 (LOCKED 6cb97ccd) — PO P-3 + Lead approval 2026-12-01;
  // the plan side (paid plans and Personal Standard, never Free) is SignCorrectPlanGate.
  'sign.correct_envelope': 'AVAILABLE',
  // access_code AVAILABLE: PO authorization (R-8) 2026-11-01 (signer path; no sender UI yet).
  'sign.access_code': 'AVAILABLE',
  // Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §1.7 / §1.8 / §1.9 (Amendment A1)
  // — built dark: SMS and WhatsApp delivery of the signing link and SMS one-time-code
  // recipient verification. Each moves to AVAILABLE only with a separate PO authorization
  // after its vendor contract, registration (10DLC / DLT / Meta templates) and counsel
  // review (A1.2). Server-side gated like sign.templates (SignFeatureGate).
  'sign.sms_delivery': 'NOT_AVAILABLE',
  'sign.whatsapp_delivery': 'NOT_AVAILABLE',
  'sign.sms_otp': 'NOT_AVAILABLE',
  // SIGN-FREE-PARITY-1 S3 (FP-R4, PO 2026-11-27) — a one-time code sent to the signer's email
  // before signing. Every plan; no outside account needed (the Sign mailer sends it).
  'sign.email_otp': 'AVAILABLE',
  // Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §1.9 + Amendment A1 — recipient
  // identity verification by government ID (Stripe Identity) and KBA (no vendor selected).
  // Built dark; going live needs the vendor contract, counsel review (BIPA/DPDP) and a
  // separate PO authorization (A1.2).
  'sign.id_verification': 'NOT_AVAILABLE',
  'sign.kba': 'NOT_AVAILABLE',
  // Feature-Parity directive §1.14 — payment collection through Stripe Connect (plans P, E).
  // Built dark (Amendment A1); AVAILABLE only with a separate PO authorization (R-8).
  'sign.payments': 'NOT_AVAILABLE',
  // Feature-Parity Directive v1.0 §1.15 — the PAdES document seal (AATL). Built dark;
  // AVAILABLE only with a separate PO authorization after the CA subscriber agreement,
  // production account and counsel review (Amendment A1 §A1.2). R-2: never marketed
  // as an advanced or qualified signature.
  'sign.document_seal': 'NOT_AVAILABLE',
  // Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §1.16 / §1.19 under Amendment
  // A1 — ports and workflows are built, but no QTSP or e-stamp aggregator is contracted.
  // Aramo is not a QTSP (R-1); neither is marketed or sold (R-2). Flipping either needs a
  // vendor contract, counsel review and a separate PO authorization (A1 §A1.2).
  'sign.qes': 'NOT_AVAILABLE',
  'sign.india_estamp': 'NOT_AVAILABLE',
  // SIGN-FREE-PARITY-1 S6 (FP-R7) — cloud storage import and export, every plan. Built dark,
  // one key per provider: each moves to AVAILABLE only with a separate PO authorization once
  // that provider's OAuth app is registered and verified (Google's restricted-scope review
  // included). sign-service also needs the provider's SIGN_CLOUD_<PROVIDER>_CLIENT_ID /
  // _CLIENT_SECRET and SIGN_CLOUD_TOKEN_KEY; without them the provider stays off.
  'sign.cloud_google_drive': 'NOT_AVAILABLE',
  'sign.cloud_onedrive': 'NOT_AVAILABLE',
  'sign.cloud_dropbox': 'NOT_AVAILABLE',
  'sign.cloud_box': 'NOT_AVAILABLE',
  // Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-8 — SharePoint for an organization
  // (filing library, picker source, the Sign admin setting). Built dark like OneDrive: it moves to
  // AVAILABLE only with a separate PO authorization (preview first). It also needs the organization's
  // Microsoft 365 connection (org-service, ORG_MICROSOFT_ENABLED) and, for filing,
  // SIGN_SHAREPOINT_FILING_ENABLED=1 on sign-service.
  'sign.cloud_sharepoint': 'NOT_AVAILABLE',
  // Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-7 — the public API and webhooks for
  // other applications. AVAILABLE as built; no plan includes them until the PO entitles plans
  // in the CCP console, and third-party use also needs SIGN_PUBLIC_API_ENABLED=1 (R-9).
  // Aramo's own applications are exempt.
  'sign.api': 'AVAILABLE',
  'sign.webhooks': 'AVAILABLE',
  // Aramo-Sign-MCP-Phase-2-Directive-v1_0-LOCKED R-12 — AI assistants over MCP (Personal and Business).
  // No plan includes it until the PO entitles plans in the CCP console; it also needs
  // SIGN_PUBLIC_API_ENABLED=1.
  'sign.mcp': 'AVAILABLE',
};

// SIGN-FREE-PARITY-1 Amendment A1 (LOCKED ce3c3eff) — PREVIEW. A key listed here stays
// NOT_AVAILABLE for everyone, except the Aramo users a service names in its own configuration
// (sign-service: SIGN_CLOUD_PREVIEW_USERS), while the provider's app awaits that provider's
// verification. Adding or removing a key is a governed PO decision (a PR), like the switch
// above; who may preview is configuration. Preview is not a launch: nothing is marketed or sold.
export const FEATURE_PREVIEW: Readonly<Record<string, boolean>> = {
  // Google Drive: OAuth app registered (GCP aramo-sign-drive), in Google's Testing mode until
  // the restricted-scope (drive.readonly) verification completes.
  'sign.cloud_google_drive': true,
  // OneDrive (Amendment A2, LOCKED e20b27a5): Entra app "Aramo Sign" registered (any Entra
  // tenant + personal Microsoft accounts); work accounts in other organizations need Microsoft
  // publisher verification before the app can go to everyone.
  'sign.cloud_onedrive': true,
  // SharePoint (Org Microsoft SharePoint Phase 3 R-8): through the product-neutral "Aramo" Entra
  // app, in preview until its publisher verification completes.
  'sign.cloud_sharepoint': true,
};

/** Unknown keys are not available (never advertise what is not registered). */
export function isFeatureAvailable(key: string, registry: Readonly<Record<string, FeatureAvailability>> = FEATURE_AVAILABILITY): boolean {
  return registry[key] === 'AVAILABLE';
}

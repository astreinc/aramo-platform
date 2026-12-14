// API-RENAME-1 (LOCKED) R-7 — moved here unchanged from libs/auth-core
// (session-orchestrator.service.ts) so scope:ats code can import it from a scope:shared lib.
//
// FIX-PORTAL-SCOPES-1 (D1) — the scope set stamped on a portal session. This is
// the SINGLE SOURCE OF TRUTH for a real portal JWT's scopes; RolesGuard checks the
// JWT claim, so this list MUST carry every portal:* scope any portal surface
// demands (reads AND writes), or that surface 403s against a real session (the
// F-P4b-1 bug: this was a stale 2-read-scope list while P2/P3 shipped write
// surfaces). It must stay ≡ the portal:* scopes the portal role is granted in the
// libs/identity seed — a structural parity test
// (session-scope-parity.spec) asserts that, derived programmatically, so it can
// never silently drift again. ADD-not-rename: a new seed portal:* scope (once its
// role grant lands) is added here + the parity test keeps the two in lockstep.
export const PORTAL_SESSION_SCOPES: string[] = [
  'portal:profile:read',
  'portal:profile:edit',
  'portal:consent:read',
  'portal:consent:write',
  'portal:verification:read',
  'portal:dispute:read',
  'portal:dispute:write',
];

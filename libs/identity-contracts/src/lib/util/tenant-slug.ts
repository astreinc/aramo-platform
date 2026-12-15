// Subdomain-Identity Directive A — tenant subdomain-slug normalization + the
// DNS-safe-charset validation that the tenant-creation invariant consumes.
//
// PLACEMENT: a leaf util in libs/identity, mirroring email-domain.ts's
// deriveAllowedDomainOrThrow. The slug is the <slug> in <slug>.aramo.ai and the
// single source of truth for "is this a valid subdomain" (the public ask-
// endpoint looks a host up by it). The validation lives HERE so the service
// spine (TenantService.provisionTenant — where the invariant belongs so every
// creation path inherits it) and any future caller (Directive B self-service
// signup) share ONE implementation: the charset rule + error code can never
// drift between call sites.
//
// The slug is also a key, so normalization matters: DNS is case-insensitive and
// the column is UNIQUE, so 'Astre' and 'astre' MUST collide — we lowercase
// (+ trim) to a canonical form BEFORE validating, mirroring normalizeEmail.

import { AramoError } from '@aramo/common';
import { RESERVED_SUBDOMAINS, SUBDOMAIN_COPY, checkSubdomain, normalizeSubdomain } from '@aramo/tenant-address';

// SUBDOMAIN-1 (LOCKED) S-1 — the format rule and the reserved names now live in the
// ONE shared lib @aramo/tenant-address (server, console, Sign web and signup read
// it): lowercase letters, digits and inner hyphens; 3–40 characters; no `xn--`
// labels; the full platform-host reserved list. This file keeps the server-side
// gate and the one reserved name the shared lib cannot carry: the talent portal's
// host label is a governed vocabulary term and this file is on the vocabulary
// script's exclude list (scripts/verify-vocabulary.sh). Stored subdomains are not
// re-validated; the rule applies to every NEW write.
const SERVER_ONLY_RESERVED: ReadonlySet<string> = new Set(['candidate']);

// Platform-Console Increment-2 PR-1 (workstream F) / Portal P1 PR-3 — the canonical
// reserved set: the shared list plus the server-only name above.
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([...RESERVED_SUBDOMAINS, ...SERVER_ONLY_RESERVED]);

/** The shared format check with the server-only reserved name (no availability). */
export function checkTenantSubdomain(raw: string) {
  return checkSubdomain(raw, SERVER_ONLY_RESERVED);
}

// Canonical form: trim + lowercase (the shared rule's normalization).
export function normalizeSlug(slug: string): string {
  return normalizeSubdomain(slug);
}

// Subdomain-Identity Directive A — the SINGLE-SOURCE slug gate at tenant creation.
// Returns the normalized label, or throws 400 VALIDATION_ERROR with
// details.reason 'reserved_slug' (a reserved name) or 'invalid_slug' (any format
// refusal), plus details.subdomain_reason (the shared rule's reason: too_short,
// too_long, invalid_characters, punycode, reserved).
export function deriveSlugOrThrow(rawSlug: string, requestId: string): string {
  const res = checkTenantSubdomain(rawSlug);
  if (res.ok) return res.subdomain;
  const reserved = res.reason === 'reserved';
  throw new AramoError(
    'VALIDATION_ERROR',
    reserved ? `Tenant slug "${res.subdomain}" is reserved` : SUBDOMAIN_COPY[res.reason],
    400,
    { requestId, details: { reason: reserved ? 'reserved_slug' : 'invalid_slug', subdomain_reason: res.reason } },
  );
}

// Subdomain-Identity Directive A — extract the single tenant slug label from a
// host, anchored to the platform root domain. Returns the normalized label for a
// host shaped EXACTLY `<slug>.<rootDomain>` (one label under the apex), or null
// for anything else.
//
// Anchoring to rootDomain is the security boundary for the cert-eligibility
// ask-endpoint: WITHOUT it, `astre.attacker.com` would yield slug 'astre' and
// (if Astre exists) greenlight a cert for an attacker-controlled host. Requiring
// the host to end in `.aramo.ai` AND carry exactly one label before it means the
// endpoint can only ever vouch for true `<slug>.aramo.ai` subdomains. A multi-
// label host (`a.b.aramo.ai`), the bare apex (`aramo.ai`), a port-only/empty
// host, or a different domain all return null → the caller treats it as
// not-eligible (404), never an error.
//
// This is a pure parse (no charset throw): an inbound label that isn't DNS-safe
// simply won't match any stored slug, so the lookup returns not-eligible. Reused
// by Directive B's host→tenant routing on the same column.
export function extractTenantSlugFromHost(
  host: string,
  rootDomain: string,
): string | null {
  // DNS is case-insensitive and the front door may include the listening port — strip it.
  // split() always yields ≥1 element; the ?? '' satisfies noUncheckedIndexedAccess.
  const hostname = host.trim().toLowerCase().split(':')[0] ?? '';
  const suffix = `.${rootDomain.trim().toLowerCase()}`;
  if (hostname.length === 0 || !hostname.endsWith(suffix)) {
    return null;
  }
  const label = hostname.slice(0, -suffix.length);
  // Exactly ONE label under the apex: no dots (rejects a.b.aramo.ai), non-empty.
  if (label.length === 0 || label.includes('.')) {
    return null;
  }
  return label;
}

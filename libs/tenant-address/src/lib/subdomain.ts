// SUBDOMAIN-1 (LOCKED) S-1 — the ONE rule for an organization's Aramo address
// (`<subdomain>.aramo.ai`). The server (libs/identity), the console, Sign web and
// the signup page all read it, so a field can never accept what the server refuses.
// Pure TypeScript, no dependency.

/** Shortest and longest address the platform accepts for a NEW subdomain. */
export const SUBDOMAIN_MIN_LENGTH = 3;
export const SUBDOMAIN_MAX_LENGTH = 40;

// A DNS label: lowercase letters and digits, inner hyphens only (RFC 1123).
const SUBDOMAIN_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

/**
 * Names an organization can never take: every platform host (the front door's own
 * server names and DNS records) and common system names. SUBDOMAIN-1 additions
 * (recon §6 risk 1: `sign`, `esign`, `staging-api`, … were reachable as tenant names
 * but could never be served) plus 12 of the original 13. The thirteenth, the talent
 * portal's host label, is a governed vocabulary term (scripts/verify-vocabulary.sh)
 * and stays in the exempt server list (libs/identity tenant-slug.ts), which passes it
 * as `extraReserved`; clients learn it from the server's live availability check.
 */
export const RESERVED_SUBDOMAINS: ReadonlySet<string> = new Set([
  // Original set (less the portal host label, see above).
  'admin', 'www', 'api', 'auth', 'app', 'portal', 'platform', 'support', 'status', 'mail', 'docs', 'assets',
  // Platform hosts and product names.
  'sign', 'esign', 'ats', 'org', 'home', 'staging', 'staging-api', 'dev', 'test', 'demo', 'sandbox', 'preview', 'eu', 'us', 'in', 'uk',
  // Sign-in and accounts.
  'login', 'logout', 'signin', 'signup', 'register', 'id', 'sso', 'oauth', 'account', 'accounts', 'my', 'me', 'user', 'users',
  // Mail and DNS.
  'smtp', 'imap', 'pop', 'mx', 'ns', 'ns1', 'ns2', 'dns', 'email', 'webmail', 'autodiscover', 'autoconfig',
  // Content and infrastructure.
  'cdn', 'static', 'media', 'files', 'download', 'downloads', 'img', 'images', 'web', 'www2', 'internal', 'ops', 'root', 'system',
  'console', 'dashboard', 'billing', 'pay', 'payments', 'help', 'security', 'legal', 'privacy', 'terms', 'blog', 'news', 'aramo',
]);

/** Why an address is refused. The first five come from this rule, the rest from the server. */
export type SubdomainReason =
  | 'too_short'
  | 'too_long'
  | 'invalid_characters'
  | 'punycode'
  | 'reserved'
  | 'subdomain_taken'
  | 'subdomain_held_by_domain'
  | 'subdomain_already_set'
  | 'subdomain_not_applicable';

export type SubdomainCheck =
  | { readonly ok: true; readonly subdomain: string }
  | { readonly ok: false; readonly subdomain: string; readonly reason: SubdomainReason };

/** Canonical form: trim and lowercase (DNS is case-insensitive; the column is unique). */
export function normalizeSubdomain(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Format check only (no availability). `extraReserved` adds names a caller holds. */
export function checkSubdomain(raw: string, extraReserved: ReadonlySet<string> = new Set()): SubdomainCheck {
  const subdomain = normalizeSubdomain(raw);
  if (subdomain.length < SUBDOMAIN_MIN_LENGTH) return { ok: false, subdomain, reason: 'too_short' };
  if (subdomain.length > SUBDOMAIN_MAX_LENGTH) return { ok: false, subdomain, reason: 'too_long' };
  if (!SUBDOMAIN_PATTERN.test(subdomain)) return { ok: false, subdomain, reason: 'invalid_characters' };
  if (subdomain.startsWith('xn--')) return { ok: false, subdomain, reason: 'punycode' };
  if (RESERVED_SUBDOMAINS.has(subdomain) || extraReserved.has(subdomain)) return { ok: false, subdomain, reason: 'reserved' };
  return { ok: true, subdomain };
}

// Second-level public suffixes where the registrable name is the THIRD label from
// the right (`manjal.co.in` → `manjal`). A short list of the common ones; any other
// domain uses the second label from the right (`acme.com` → `acme`).
const MULTI_PART_SUFFIXES: ReadonlySet<string> = new Set([
  'co.in', 'net.in', 'org.in', 'firm.in', 'gen.in', 'ind.in', 'ac.in', 'edu.in', 'gov.in', 'res.in',
  'co.uk', 'org.uk', 'me.uk', 'ltd.uk', 'plc.uk', 'ac.uk', 'gov.uk',
  'com.au', 'net.au', 'org.au', 'co.nz', 'org.nz', 'com.sg', 'com.my', 'com.hk', 'co.jp', 'co.kr',
  'co.za', 'com.br', 'com.mx', 'com.ar', 'com.cn', 'com.tw', 'com.tr', 'co.id', 'co.th', 'com.ph', 'com.pk', 'com.bd', 'com.ng',
  'ae.org', 'com.sa', 'co.il',
]);

/** The registrable name of a domain (`manjal.co.in` → `manjal`, `mail.acme.com` → `acme`), or null. */
export function registrableLabel(domain: string): string | null {
  const labels = domain.trim().toLowerCase().replace(/\.+$/, '').split('.').filter((l) => l.length > 0);
  if (labels.length < 2) return null;
  const lastTwo = labels.slice(-2).join('.');
  if (MULTI_PART_SUFFIXES.has(lastTwo)) return labels.length >= 3 ? (labels[labels.length - 3] ?? null) : null;
  return labels[labels.length - 2] ?? null;
}

/**
 * The suggested address for a work email (`shop@manjal.co.in` → `manjal`), or null
 * when there is no usable one. Never derived from the organization name (PO ruling).
 * Availability is the server's call; this only proposes a well-formed name.
 */
export function suggestSubdomainFromEmail(email: string): string | null {
  const at = email.lastIndexOf('@');
  if (at < 0) return null;
  const label = registrableLabel(email.slice(at + 1));
  if (label === null) return null;
  const proposed = label.slice(0, SUBDOMAIN_MAX_LENGTH).replace(/-+$/, '');
  return checkSubdomain(proposed).ok ? proposed : null;
}

/** The full address shown to people (`manjal.aramo.ai`). */
export function subdomainHost(subdomain: string, rootDomain = 'aramo.ai'): string {
  return `${subdomain}.${rootDomain}`;
}

/** The words shown for each refusal (one copy for every surface). */
export const SUBDOMAIN_COPY: Readonly<Record<SubdomainReason, string>> = {
  too_short: `Use at least ${SUBDOMAIN_MIN_LENGTH} characters.`,
  too_long: `Use ${SUBDOMAIN_MAX_LENGTH} characters or fewer.`,
  invalid_characters: 'Use lowercase letters, numbers and hyphens, starting and ending with a letter or number.',
  punycode: 'This address isn’t allowed. Use plain letters and numbers.',
  reserved: 'This address is reserved by Aramo. Choose another.',
  subdomain_taken: 'This address is already taken. Choose another.',
  subdomain_held_by_domain: 'This address belongs to another organization’s domain. Choose another.',
  subdomain_already_set: 'Your organization already has an Aramo address.',
  subdomain_not_applicable: 'Personal accounts don’t have an Aramo address.',
};

export const SUBDOMAIN_FIELD_COPY = {
  label: 'Your Aramo address',
  help: 'Your team signs in to your organization at this address. Choose a short name, for example your company’s name. It can’t be changed later.',
  available: 'This address is available.',
  checking: 'Checking…',
} as const;

/** Every refusal reason, in a fixed order (for exhaustive tests and contracts). */
export const SUBDOMAIN_REASONS: readonly SubdomainReason[] = Object.keys(SUBDOMAIN_COPY) as SubdomainReason[];

// SUBDOMAIN-1 (LOCKED) S-1 — the one rule for an organization's Aramo address.
export {
  SUBDOMAIN_MIN_LENGTH,
  SUBDOMAIN_MAX_LENGTH,
  RESERVED_SUBDOMAINS,
  SUBDOMAIN_COPY,
  SUBDOMAIN_FIELD_COPY,
  SUBDOMAIN_REASONS,
  normalizeSubdomain,
  checkSubdomain,
  registrableLabel,
  suggestSubdomainFromEmail,
  subdomainHost,
  type SubdomainReason,
  type SubdomainCheck,
} from './lib/subdomain.js';

// AUTH-SIGNIN-1 Amendment A1 (LOCKED) — the central sign-in relay configuration.
//
// One fixed host (AUTH_CENTRAL_HOST, e.g. auth.aramo.ai) is the only Cognito return
// address for the tenant-host consumers (org, recruiter). It is OFF unless
// AUTH_CENTRAL_SIGNIN is exactly 'on' — off = today's per-host behaviour, unchanged.
// The relay host is recognised by an exact (lower-case) match, never a pattern, and
// it is not a new host class: the closed HOST_CLASSES vocabulary stays as it is.

export const CENTRAL_SIGNIN_CONSUMERS: readonly string[] = ['org', 'recruiter'];

/** Ticket lifetimes (seconds): the hop to the relay and the sign-out return. */
export const RELAY_TICKET_MAX_AGE_SEC = 600;

/** The cookie that binds the hand-back to the browser that started the sign-in (organization host). */
export const RELAY_NONCE_COOKIE_PREFIX = 'aramo_relay_nonce_';
/** The relay's own sign-out return cookie (relay host). */
export const RELAY_SIGNOUT_COOKIE = 'aramo_relay_signout';

const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** The relay host when the switch is on and the host is well-formed, else null. */
export function centralSigninHost(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env['AUTH_CENTRAL_SIGNIN'] !== 'on') return null;
  const host = (env['AUTH_CENTRAL_HOST'] ?? '').trim().toLowerCase();
  return HOST_RE.test(host) ? host : null;
}

/** The request's host name: lower-case, without a port. */
export function hostnameOf(hostHeader: string | undefined): string {
  return (hostHeader ?? '').trim().toLowerCase().split(':')[0] ?? '';
}

/** The host name of a validated base URL (`https://manjal.aramo.ai` → `manjal.aramo.ai`), or null. */
export function hostOfBase(base: string | null): string | null {
  if (base === null) return null;
  try {
    return new URL(base).host.toLowerCase();
  } catch {
    return null;
  }
}

export function relayBase(host: string): string {
  return `https://${host}`;
}

export function relayNonceCookie(consumer: string): string {
  return `${RELAY_NONCE_COOKIE_PREFIX}${consumer}`;
}

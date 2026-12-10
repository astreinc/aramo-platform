// ES-1 — the envelope lifecycle status sets (§10 / R-3-3). Pure values.
// Client Rule Consolidation C2-4 — moved here from libs/sign/src/lib/domain/
// envelope-lifecycle.ts, which keeps assertTransition (it throws a libs/sign domain
// error) and re-exports these. The database compare-and-set
// (EsignRepository.transitionEnvelopeIn) still decides whether a transition wins.

export const ENVELOPE_TRANSITIONS: Readonly<Record<string, readonly string[]>> = {
  DRAFT: ['SENT', 'VOIDED'],
  SENT: ['IN_PROGRESS', 'DECLINED', 'VOIDED', 'EXPIRED'],
  IN_PROGRESS: ['COMPLETED', 'DECLINED', 'VOIDED', 'EXPIRED'],
  COMPLETED: [],
  DECLINED: [],
  VOIDED: [],
  EXPIRED: [],
};

// Terminal: no outgoing transition; every signer action is refused.
export const TERMINAL_ENVELOPE_STATUSES: readonly string[] = ['COMPLETED', 'DECLINED', 'VOIDED', 'EXPIRED'];

// Signable: a signer capability may act (exchange, disclose, fill, complete, decline).
export const SIGNABLE_ENVELOPE_STATUSES: readonly string[] = ['SENT', 'IN_PROGRESS'];

export function isTerminalEnvelopeStatus(status: string): boolean {
  return TERMINAL_ENVELOPE_STATUSES.includes(status);
}

// The statuses from which `to` is reachable in one step.
export function predecessorsOf(to: string): string[] {
  return Object.entries(ENVELOPE_TRANSITIONS)
    .filter(([, next]) => next.includes(to))
    .map(([from]) => from);
}

// UAT 2026-12-09 — "Expiring soon" on the web dashboard. The server listed sent_at + 7 days (the
// signing LINK's lifetime) as the expiry, so an envelope whose link had lapsed showed "today" for
// weeks while the envelope itself expired later (detail page: "expires Dec 11"). The ONE rule:
// the list is the envelope's own expiry, from now up to EXPIRING_SOON_DAYS ahead, soonest first.

/** How far ahead "Expiring soon" looks. */
export const EXPIRING_SOON_DAYS = 3;

/** True when an envelope that expires at `expiresAt` belongs in "Expiring soon" (not past, at most 3 days away). */
export function isExpiringSoon(expiresAt: Date, now: Date = new Date()): boolean {
  const left = expiresAt.getTime() - now.getTime();
  return left >= 0 && left <= EXPIRING_SOON_DAYS * 86_400_000;
}

/** "today", "tomorrow" or "N days left", counted in calendar days of the viewer's own clock. */
export function expiresInLabel(expiresAt: Date, now: Date = new Date()): string {
  const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const days = Math.max(0, Math.round((day(expiresAt) - day(now)) / 86_400_000));
  return days === 0 ? 'today' : days === 1 ? 'tomorrow' : `${days} days left`;
}

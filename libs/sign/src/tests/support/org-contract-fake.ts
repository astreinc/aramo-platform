import { InMemoryOrgService } from '@aramo/common';

import type { SignConvenienceLifecycle, SignOrgFactsPort, SignTenantUser } from '../../lib/ports/sign-org-facts.port.js';
import type { SignVerifiedEmailPort, VerifiedEmailProof } from '../../lib/ports/sign-verified-email.port.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 / R-8 (S7).
//
// libs/sign's repositories read organization facts (SignOrgFactsPort) and verified-email facts
// (SignVerifiedEmailPort) through ports; sign-service binds them to org-service's contracts (and the
// email proof to auth-service's sign-in links). libs/sign's DB-backed specs build the repositories directly,
// with no org-service: they bind THIS, answered from ONE shared contract fake (@aramo/common
// InMemoryOrgService) — the organization facts through the fake's R-3 / R-6 facades, exactly as
// sign-service's SignOrgFactsAdapter reads them.
//
// Composed here over the fake's public state (S7 fake gaps, reported to the lead): the sign-in links are
// auth-service's, so the federated links and verified Personal signups a spec seeds live in `links` /
// `verifiedSignups`, and the verified-email rule (M-A15 §3.2 / W2 rule 1: the ONE active account whose email a
// qualifying federated link — google / microsoft / apple, email snapshot equal to the account email — or a
// verified Personal signup proves; the proof time is the earliest qualifying link) is evaluated over them and
// the fake's users. The owners' specs (org-service verified-email, auth-service email proof) cover the real
// rule (owner coverage).

const QUALIFYING_IDPS: ReadonlySet<string> = new Set(['google', 'microsoft', 'apple']);
const norm = (e: string): string => e.trim().toLowerCase();

export interface FakeSignInLink {
  user_id: string;
  email_snapshot: string | null;
  created_at: Date;
  /** The recorded provider; null = an admin-created link (no provider). */
  idp: string | null;
}

export class SignOrgFactsFake implements SignOrgFactsPort, SignVerifiedEmailPort {
  readonly links: FakeSignInLink[] = [];
  /** user id → the email a verified Personal signup proved. */
  readonly verifiedSignups = new Map<string, string>();

  constructor(readonly org: InMemoryOrgService = new InMemoryOrgService()) {}

  /** Records a sign-in link of the user (auth-service's fact). */
  link(user_id: string, email_snapshot: string | null, created_at: Date = new Date(), idp: string | null = 'google'): void {
    this.links.push({ user_id, email_snapshot, created_at, idp });
  }

  /** The M-A8 tombstone removes the user's sign-in links (auth-service's removeForUser). */
  removeLinks(user_id: string): void {
    for (let i = this.links.length - 1; i >= 0; i--) if (this.links[i]?.user_id === user_id) this.links.splice(i, 1);
  }

  // ── SignOrgFactsPort (as SignOrgFactsAdapter reads org-service) ──

  async tenantUnderLegalHold(tenant_id: string): Promise<boolean> {
    return (await this.org.directory.tenant({ tenant_id }))?.legal_hold === true;
  }

  tenantsUnderLegalHold(): Promise<string[]> {
    return this.org.signRetention.tenantsUnderLegalHold();
  }

  async activeUserEmail(q: SignTenantUser): Promise<string | null> {
    const u = await this.org.directory.user({ tenant_id: q.tenant_id, user_id: q.user_id });
    return u !== null && u.is_active && u.deactivated_at === null ? u.email : null;
  }

  async userEmails(q: { tenant_id: string; user_ids: readonly string[] }): Promise<Array<{ user_id: string; email: string }>> {
    if (q.user_ids.length === 0) return [];
    return (await this.org.directory.users({ tenant_id: q.tenant_id, user_ids: [...q.user_ids] })).map((u) => ({ user_id: u.user_id, email: u.email }));
  }

  async convenienceLifecycle(as_of: Date, pairs: readonly SignTenantUser[]): Promise<SignConvenienceLifecycle[]> {
    if (pairs.length === 0) return [];
    const items = await this.org.signRetention.usersLifecycle({ as_of, pairs });
    return items.map((i) => ({ tenant_id: i.tenant_id, user_id: i.user_id, organization_closed: i.tenant_closed, user_removed: i.membership_inactive, user_deactivated: i.user_inactive }));
  }

  // ── SignVerifiedEmailPort ──

  private qualifyingLinks(user_id: string, email: string): FakeSignInLink[] {
    return this.links.filter((l) => l.user_id === user_id && l.idp !== null && QUALIFYING_IDPS.has(l.idp) && l.email_snapshot !== null && norm(l.email_snapshot) === email);
  }

  async verifiedUserByEmail(email: string): Promise<{ user_id: string; tenant_id: string } | null> {
    const wanted = norm(email);
    this.org.calls.push({ port: 'verifiedEmail', method: 'verifiedUserByEmail', args: { email: wanted } });
    if (wanted.length === 0) return null;
    const matches = [...this.org.users.values()].filter(
      (u) =>
        u.is_active &&
        u.deactivated_at === null &&
        norm(u.email) === wanted &&
        (this.qualifyingLinks(u.user_id, wanted).length > 0 || (this.verifiedSignups.has(u.user_id) && norm(this.verifiedSignups.get(u.user_id) ?? '') === wanted)),
    );
    const only = matches.length === 1 ? matches[0] : undefined;
    return only === undefined ? null : { user_id: only.user_id, tenant_id: only.tenant_id };
  }

  async verifiedEmailProof(user_id: string, user_tenant_id?: string): Promise<VerifiedEmailProof | null> {
    const tenant_id = user_tenant_id ?? this.org.users.get(user_id)?.tenant_id;
    if (tenant_id === undefined) return null;
    const u = await this.org.directory.user({ tenant_id, user_id });
    if (u === null || !u.is_active || u.deactivated_at !== null) return null;
    const email = norm(u.email);
    if (email.length === 0) return null;
    const times = this.qualifyingLinks(user_id, email).map((l) => l.created_at.getTime());
    return times.length === 0 ? null : { email, proven_at: new Date(Math.min(...times)) };
  }
}

import { PrismaService } from './prisma/prisma.service.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 / R-5 (S4b part 2).
//
// The sign-in link tables are auth-service's (auth_storage). org-service reaches them only through auth-service's
// signed /internal/auth/sign-in-links/* routes; production code here never reads them. A spec that boots an
// AppModule against ONE seeded test database, with no auth-service to call, answers those routes in-process
// with THIS: the same statements auth-service's SignInLinkRepository runs (removeAllForUser, retirementFacts),
// issued on the test database connection. org-service's own specs only (the owner's test database).

type Raw = Pick<PrismaService, '$queryRawUnsafe' | '$executeRawUnsafe' | '$transaction'>;

export interface InProcessAuthSignInLinks {
  removeAllForUser(user_id: string): Promise<{ external_identities: number; external_identity_idps: number; pending_links: number }>;
  retirementFacts(user_id: string, emails: readonly string[]): Promise<{ cognito_sub: string | null; links: number; shared_identity_users: number }>;
}

export function inProcessAuthSignInLinks(prisma: Raw): InProcessAuthSignInLinks {
  return {
    async removeAllForUser(user_id) {
      const idps = await prisma.$executeRawUnsafe(
        `DELETE FROM auth_storage."ExternalIdentityIdp" p USING auth_storage."ExternalIdentity" e WHERE p.external_identity_id = e.id AND e.user_id = $1::uuid`,
        user_id,
      );
      const external = await prisma.$executeRawUnsafe(`DELETE FROM auth_storage."ExternalIdentity" WHERE user_id = $1::uuid`, user_id);
      const pending = await prisma.$executeRawUnsafe(`DELETE FROM auth_storage."PendingIdentityLink" WHERE matched_user_id = $1::uuid OR code_target_user_id = $1::uuid`, user_id);
      return { external_identities: external, external_identity_idps: idps, pending_links: pending };
    },
    async retirementFacts(user_id, emails) {
      const links = await prisma.$queryRawUnsafe<Array<{ provider: string; provider_subject: string; email_snapshot: string | null }>>(
        `SELECT provider, provider_subject, email_snapshot FROM auth_storage."ExternalIdentity" WHERE user_id = $1::uuid ORDER BY created_at ASC`,
        user_id,
      );
      const cognito_sub = links.find((l) => l.provider === 'cognito')?.provider_subject ?? null;
      let sameSubject = 0;
      for (const l of links) {
        const r = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
          `SELECT count(*)::int AS n FROM auth_storage."ExternalIdentity" WHERE user_id <> $1::uuid AND provider = $2 AND provider_subject = $3`,
          user_id,
          l.provider,
          l.provider_subject,
        );
        sameSubject += r[0]?.n ?? 0;
      }
      const all = [...new Set([...emails.map((e) => e.trim().toLowerCase()), ...links.map((l) => (l.email_snapshot ?? '').trim().toLowerCase())].filter((e) => e !== ''))];
      const rows =
        all.length === 0
          ? [{ n: 0 }]
          : await prisma.$queryRawUnsafe<Array<{ n: number }>>(
              `SELECT count(DISTINCT e.user_id)::int AS n FROM auth_storage."ExternalIdentity" e
                 JOIN auth_storage."ExternalIdentityIdp" p ON p.external_identity_id = e.id
                WHERE e.user_id <> $1::uuid AND lower(e.email_snapshot) = ANY($2::text[])`,
              user_id,
              all,
            );
      return { cognito_sub, links: links.length, shared_identity_users: sameSubject + (rows[0]?.n ?? 0) };
    },
  };
}

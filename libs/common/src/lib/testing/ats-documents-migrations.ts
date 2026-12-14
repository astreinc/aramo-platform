import { readdirSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-1 — the ONE shared
// migration set for the ATS document tables (ats_documents: Document, DocumentRevision,
// DocumentArtifact, DocumentEvent, DocumentAssociation, DocumentRequirement, DocumentPacket,
// DocumentPacketItem, IdempotencyKey, OutboxEvent) on a throwaway Postgres. Every integration spec
// that writes or reads ATS document rows takes its set from HERE, so the next ats_documents
// migration is a ONE-LINE edit, not an N-spec sweep (shared-helper law).
//
// The ats_documents init migration installs trg_s2_guard_talent_write (consent.s2_guard_talent_write)
// and an append-only DocumentEvent rule that calls consent.s2_authorized_record_ids, so the consent
// migrations up to the S2 write serialization are a prerequisite. They are self-contained (every
// talent_record reference is guarded by to_regclass or lives in a plpgsql body). A spec that already
// applies those consent migrations asks for the set WITHOUT them ({ consent: false }).
//
// Paths are repo-root-relative; each consumer resolves them against the repo root it computes from
// its own __dirname (precedent: identity-migrations.ts).

// The consent migrations the ats_documents init needs, in timestamp order.
export const ATS_DOCUMENTS_CONSENT_PREREQUISITE_MIGRATIONS: readonly string[] = [
  'libs/consent/prisma/migrations/20260429164414_initial_consent_schema/migration.sql',
  'libs/consent/prisma/migrations/20260630170000_rekey_consent_to_talent_record/migration.sql',
  'libs/consent/prisma/migrations/20261016160000_s2_talent_erasure_run/migration.sql',
  'libs/consent/prisma/migrations/20261016180000_s2_erasure_run_authorization/migration.sql',
  'libs/consent/prisma/migrations/20261016190000_s2_erasure_write_serialization/migration.sql',
];

// The libs/ats-documents migrations, in timestamp order. The next one = append ONE line here.
export const ATS_DOCUMENTS_MIGRATIONS: readonly string[] = [
  'libs/ats-documents/prisma/migrations/20261214160000_ats_documents_init/migration.sql',
];

export interface AtsDocumentsMigrationOptions {
  // false when the spec already applies the consent prerequisites itself (default true).
  consent?: boolean;
}

// The migration directory name (timestamp-prefixed) — the global sort key tools/db-sync-local.sh uses.
function migrationName(path: string): string {
  return basename(dirname(path));
}

function byMigrationName(a: string, b: string): number {
  return migrationName(a).localeCompare(migrationName(b));
}

// The consent prerequisites (unless { consent: false }) + the ats_documents migrations, absolute,
// in timestamp order. For a spec whose documents/talent set is hand-listed or lib-listed: append this
// after it.
export function resolveAtsDocumentsMigrations(repoRoot: string, options: AtsDocumentsMigrationOptions = {}): string[] {
  const rel = [...(options.consent === false ? [] : ATS_DOCUMENTS_CONSENT_PREREQUISITE_MIGRATIONS), ...ATS_DOCUMENTS_MIGRATIONS];
  return rel.map((p) => resolve(repoRoot, p)).sort(byMigrationName);
}

// Every libs/documents migration (the whole directory, as the documents specs have always globbed it)
// + the consent prerequisites (unless { consent: false }) + the ats_documents migrations, absolute, in
// the GLOBAL timestamp order tools/db-sync-local.sh applies (migration directory name).
export function resolveDocumentsWithAtsDocumentsMigrations(repoRoot: string, options: AtsDocumentsMigrationOptions = {}): string[] {
  const dir = resolve(repoRoot, 'libs/documents/prisma/migrations');
  const documents = readdirSync(dir)
    .filter((n) => /^\d/.test(n))
    .map((n) => resolve(dir, n, 'migration.sql'));
  return [...documents, ...resolveAtsDocumentsMigrations(repoRoot, options)].sort(byMigrationName);
}


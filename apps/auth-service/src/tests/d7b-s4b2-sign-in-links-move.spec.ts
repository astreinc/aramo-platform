import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { AUTH_STORAGE_MIGRATIONS } from '@aramo/common';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED §2 / R-5, S4b part 2 — the sign-in link tables
// (ExternalIdentity, ExternalIdentityIdp, PendingIdentityLink) move from identity to auth_storage. Read as text
// here; the Postgres proof is the gated libs/auth-storage d7b-sign-in-links-move.integration.spec.ts.

const ROOT = resolve(__dirname, '../../../..');
const REL = 'libs/auth-storage/prisma/migrations/20261215140000_d7b_sign_in_links_to_auth_storage/migration.sql';
const MIGRATION = readFileSync(resolve(ROOT, REL), 'utf8');
const ROLES_SQL = readFileSync(resolve(ROOT, 'deploy/db-roles/aramo-domain-roles.sql'), 'utf8');
const TABLES = ['ExternalIdentity', 'ExternalIdentityIdp', 'PendingIdentityLink'] as const;

describe('the move migration', () => {
  it('is registered with the auth_storage migration set', () => {
    expect(AUTH_STORAGE_MIGRATIONS).toContain(REL);
  });

  it('per table: copies every row, verifies count and md5 checksum (refusing on a mismatch), and only then drops the identity sources', () => {
    const firstDrop = MIGRATION.indexOf('DROP TABLE "identity".');
    for (const t of TABLES) {
      const copy = MIGRATION.indexOf(`INSERT INTO "auth_storage"."${t}"`);
      const check = MIGRATION.indexOf(`${t} copy verification failed`);
      expect(copy).toBeGreaterThan(0);
      expect(check).toBeGreaterThan(copy);
      expect(firstDrop).toBeGreaterThan(check);
      expect(MIGRATION).toContain(`DROP TABLE "identity"."${t}"`);
    }
    expect(MIGRATION).toMatch(/md5\(/);
    expect(MIGRATION).toMatch(/count\(\*\)/);
  });

  it('refuses a non-empty destination while the source exists; an absent source is a no-op', () => {
    expect(MIGRATION).toContain('already holds sign-in link rows');
    expect(MIGRATION).toMatch(/to_regclass\('identity\."ExternalIdentity"'\) IS NULL THEN\s+RETURN/);
  });

  it('keeps user_id as a plain uuid: no foreign key leaves auth_storage (the Idp → link cascade stays inside it)', () => {
    expect(MIGRATION).not.toMatch(/REFERENCES "identity"/);
    expect(MIGRATION).toMatch(/REFERENCES "auth_storage"\."ExternalIdentity"\("id"\) ON DELETE CASCADE/);
  });

  it('grants the three tables to aramo_auth_rw only; splitDdl-safe (no semicolon inside a comment line)', () => {
    expect(MIGRATION).toContain('TO aramo_auth_rw');
    expect(MIGRATION).not.toMatch(/aramo_(sign|ats|org|platform|documents)_rw/);
    for (const line of MIGRATION.split('\n')) if (line.trim().startsWith('--')) expect(line).not.toContain(';');
  });
});

describe('the domain roles script', () => {
  it('converges the three tables to aramo_auth_rw only (revoked from PUBLIC and every other group role, Sign included)', () => {
    const block = ROLES_SQL.slice(ROLES_SQL.indexOf('DO $auth_sign_in_links$'), ROLES_SQL.indexOf('$auth_sign_in_links$;'));
    for (const t of TABLES) expect(block).toContain(`'${t}'`);
    expect(block).toContain('REVOKE ALL ON TABLE auth_storage.%I FROM PUBLIC');
    for (const r of ['aramo_ats_rw', 'aramo_sign_rw', 'aramo_platform_rw', 'aramo_org_rw', 'aramo_documents_rw']) expect(block).toContain(`'${r}'`);
    expect(block).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE auth_storage.%I TO aramo_auth_rw');
    expect(block).not.toMatch(/GRANT[^;]*aramo_sign_rw/);
  });

  it('$verify$ proves the identity copies are gone, nobody else reaches the tables, and aramo_auth_rw can', () => {
    const verify = ROLES_SQL.slice(ROLES_SQL.indexOf('DO $verify$'));
    expect(verify).toContain('identity.% still exists (D-7(b) R-5: run migration 20261215140000_d7b_sign_in_links_to_auth_storage first)');
    expect(verify).toContain('reaches auth_storage.% (D-7(b) R-5: aramo_auth_rw only)');
    expect(verify).toContain('aramo_auth_rw needs SELECT, INSERT, UPDATE and DELETE on auth_storage.%');
  });
});

describe('the move migration under the naive splitter the shared migration set is applied with', () => {
  it('splits into the CREATE statements and two whole DO blocks', () => {
    const parts = MIGRATION.replace(/--[^\n]*$/gm, '')
      .split(/;\s*\n/)
      .map((x) => x.trim())
      .filter((x) => x.length > 0);
    const blocks = parts.filter((x) => x.startsWith('DO $$'));
    expect(blocks).toHaveLength(2);
    for (const b of blocks) expect(b.endsWith('$$')).toBe(true);
    expect(parts.every((x) => x.startsWith('CREATE ') || x.startsWith('DO $$'))).toBe(true);
  });
});

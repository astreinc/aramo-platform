// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED, A3-6 — the one cut-over
// copy job, command line. Procedure: doc/runbooks/RELEASE-box.md, "ONE-TIME: Documents Amendment A3
// cut-over". Every mode prints a JSON summary (ids, keys, counts and hashes only — never a document
// value or a secret).
//
//   npm run -s documents:a3-cutover -- <mode> [--out <file>] [--record <file>] [--page-size <n>]
//
//   --inventory  read-only (one REPEATABLE READ READ ONLY transaction): rows per table per class
//                (ATS / SIGN), Sign CORE_REF by origin, legacy esign/source OWNED rows, template
//                assets, pending source_artifact_id conversions, objects and bytes per destination
//                bucket, missing ATS routes, blockers (classification conflicts, erased-talent refs),
//                and (Amendment A4-2) sign_group_archive: the Sign-group rows per table, the archive
//                rows already written / still to write, the Sign-group file objects and bytes (A4-3a: an
//                enveloped document's files too; a purged envelope's counted, never copied).
//   --dry-run    the whole row copy (ATS rows, template-asset conversions, Sign row conversions,
//                routes) inside ONE transaction, then ROLLBACK; prints the object plan (source
//                bucket/key -> destination bucket/key, size, expected SHA-256). No object is read
//                or written; no bucket setting is needed.
//   --copy       idempotent and resumable (see cutover.lib.ts "Resume store"). Order: ATS rows (FK
//                order) -> Sign-group rows into sign."LegacyRenderRecord" (A4-2, FK order) -> the
//                Sign-group files into the Sign bucket (A4-3 / A4-3a) -> template assets +
//                source_artifact_id conversions -> Sign objects + row conversion -> missing routes.
//                Exit 1 when any item failed (re-run is safe).
//   --verify     row counts + ordered md5 per table, every Sign and template object downloaded and
//                hashed at its new location, zero CORE_REF, zero legacy keys, zero pending
//                conversions, zero missing routes, sign_group_archived (A4-2: every Sign-group row
//                archived, md5 equal, per table) and sign_legacy_render_objects (A4-3); then VALIDATE CONSTRAINT
//                "EnvelopeDocument_owned_only_check". Writes the verify record (--record, 0600):
//                its run_id, the source-side inventory digest and the delete plan. Exit 1 if any
//                check failed.
//   --delete     refuses unless --record is a PASSED version-3 verify record carrying a passed
//                sign_group_archived and sign_legacy_render_objects (A4-4), whose inventory digest
//                equals the live one AND env DOCUMENTS_A3_DELETE_AUTHORIZED=<the record's run_id> (PO
//                authorization). Under its locks it re-proves the archive (STALE_ARCHIVE otherwise),
//                deletes every row of the 10 moving `documents` tables in one transaction, then the
//                moved objects in the ATS bucket (every Sign-group file only once its Sign copy
//                hashes right, a purged envelope's without a copy, template assets, legacy esign/source sources; never an
//                ATS-class artifact).
//
// Environment: DATABASE_URL (operator/owner login: reaches documents, ats_documents, sign,
// signature_routing, consent, subscription). --copy / --verify / --delete also need
// S3_RESUME_BUCKET, DOCUMENTS_BUCKET, SIGN_ARTIFACT_BUCKET and each bucket's principal (cutover.s3.ts).
// Exit codes: 0 = done / passed; 1 = finished with failures or a failed check; 2 = refused / error.

import { readFileSync, writeFileSync } from 'node:fs';

import { Client } from 'pg';

import {
  CutoverRefusal,
  type VerifyRecord,
  buildInventory,
  runCopy,
  runDelete,
  runVerify,
} from './cutover.lib.js';
import { PgCutoverStore } from './cutover.pg.js';
import { S3ObjectPort, loadBucketConfigs } from './cutover.s3.js';

const MODES = ['--inventory', '--dry-run', '--copy', '--verify', '--delete'] as const;
type Mode = (typeof MODES)[number];

export interface ParsedArgs {
  mode: Mode;
  out?: string;
  record?: string;
  pageSize: number;
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const modes = argv.filter((a) => (MODES as readonly string[]).includes(a));
  if (modes.length !== 1) throw new CutoverRefusal('BAD_ARGUMENT', `exactly one mode: ${MODES.join(' | ')}`);
  const out: ParsedArgs = { mode: modes[0] as Mode, pageSize: 500 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] ?? '';
    if ((MODES as readonly string[]).includes(a)) continue;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new CutoverRefusal('BAD_ARGUMENT', `${a} needs a value`);
    if (a === '--out') out.out = v;
    else if (a === '--record') out.record = v;
    else if (a === '--page-size') {
      if (!/^[1-9][0-9]{0,4}$/.test(v)) throw new CutoverRefusal('BAD_ARGUMENT', '--page-size must be 1..99999');
      out.pageSize = Number(v);
    } else throw new CutoverRefusal('BAD_ARGUMENT', `unknown argument ${a}`);
    i += 1;
  }
  if ((out.mode === '--verify' || out.mode === '--delete') && out.record === undefined) {
    throw new CutoverRefusal('BAD_ARGUMENT', `${out.mode} needs --record <file>`);
  }
  return out;
}

function emit(path: string | undefined, value: unknown): void {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (path !== undefined) writeFileSync(path, text, { mode: 0o600 });
  process.stdout.write(text);
}

function dbUrl(): string {
  const url = process.env['DATABASE_URL'];
  if (url === undefined || url === '') throw new CutoverRefusal('BAD_ENV', 'DATABASE_URL is not set');
  return url;
}

export async function main(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv);
  switch (args.mode) {
    case '--inventory': {
      const db = new Client({ connectionString: dbUrl(), application_name: 'aramo-documents-a3-cutover' });
      await db.connect();
      try {
        await db.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const inv = buildInventory(await new PgCutoverStore(db, true).snapshot());
        await db.query('ROLLBACK');
        emit(args.out, { mode: 'inventory', ...inv });
        return 0;
      } finally {
        await db.end();
      }
    }
    case '--dry-run': {
      const store = await PgCutoverStore.connect(dbUrl(), true);
      try {
        const r = await runCopy(store, null, { dryRun: true, pageSize: args.pageSize });
        emit(args.out, { ...r, rolled_back: true });
        return 0;
      } finally {
        await store.close(); // ROLLBACK
      }
    }
    case '--copy': {
      const objects = new S3ObjectPort(loadBucketConfigs(process.env));
      const store = await PgCutoverStore.connect(dbUrl(), false);
      try {
        const r = await runCopy(store, objects, { dryRun: false, pageSize: args.pageSize });
        emit(args.out, r);
        return r.failures.length === 0 ? 0 : 1;
      } finally {
        await store.close();
      }
    }
    case '--verify': {
      const objects = new S3ObjectPort(loadBucketConfigs(process.env));
      const store = await PgCutoverStore.connect(dbUrl(), false);
      try {
        const rec = await runVerify(store, objects);
        writeFileSync(args.record as string, `${JSON.stringify(rec, null, 2)}\n`, { mode: 0o600 });
        emit(args.out, { mode: 'verify', record_sha256: rec.record_sha256, run_id: rec.body.run_id, passed: rec.body.passed, inventory_digest: rec.body.inventory_digest, archive_digest: rec.body.archive_digest, checks: rec.body.checks, delete_plan: { rows: rec.body.delete_plan.rows, objects: rec.body.delete_plan.objects.length } });
        return rec.body.passed ? 0 : 1;
      } finally {
        await store.close();
      }
    }
    case '--delete': {
      let record: VerifyRecord | null = null;
      try {
        record = JSON.parse(readFileSync(args.record as string, 'utf8')) as VerifyRecord;
      } catch {
        record = null;
      }
      const objects = new S3ObjectPort(loadBucketConfigs(process.env));
      const store = await PgCutoverStore.connect(dbUrl(), false);
      try {
        const r = await runDelete(store, objects, record, process.env);
        emit(args.out, { mode: 'delete', ...r });
        return r.objects.skipped.length === 0 ? 0 : 1;
      } finally {
        await store.close();
      }
    }
  }
}

/** The arguments after this script's own entry (the jiti runner leaves the script path in argv). */
export function scriptArgs(argv: readonly string[]): string[] {
  const i = argv.findIndex((a) => /documents-a3-cutover[\\/]cutover\.ts$/.test(a));
  return i < 0 ? [] : argv.slice(i + 1);
}

if (process.env['VITEST'] === undefined && process.argv.some((a) => /documents-a3-cutover[\\/]cutover\.ts$/.test(a))) {
  main(scriptArgs(process.argv)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`documents-a3-cutover: REFUSED/FAILED — ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(2);
    },
  );
}

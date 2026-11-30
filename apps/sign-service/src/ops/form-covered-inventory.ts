// Aramo-Sign-Form-Flatten-1-Directive-v1_0-LOCKED FF-4 — READ-ONLY re-issue list. Every
// executed (not purged) document of a COMPLETED envelope whose stored SOURCE still carries a
// live PDF form (widgets): its signed copy was drawn under those widgets, so a viewer shows
// the empty form over the signatures and values (envelope 11bb8166). Lists ids and counts
// only (never a field value). Reads the database in a READ ONLY transaction and the sources
// through the sign-service's own source resolver; writes nothing anywhere.
//
// ⛔ Re-issuing the listed envelopes is a SEPARATE PO authorization (directive FF-4). The
// existing executed-reissue tool covers only the M-A13 R-1b cause today.
//
// Usage (env: DATABASE_URL + the source-storage settings of the sign-service: SIGN_ARTIFACT_*,
// the platform object-storage env, DOCUMENTS_API_URL + SIGN_WEBHOOK_SIGNING_SECRET):
//   npm run sign:form-covered-inventory -- [--tenant <uuid>] [--envelope <uuid> ...]
// In the sign-service image:
//   node dist/apps/sign-service/src/ops/form-covered-inventory.js [--tenant <uuid>]
import { createAramoLogger } from '@aramo/common';
import { formWidgetCount } from '@aramo/documents-rendering';
import { ObjectStorageService, S3ClientFactory } from '@aramo/object-storage';
import { PrismaService } from '@aramo/sign';

import { DocumentSourceHttpAdapter } from '../app/document-source-http.adapter.js';
import { EnvelopeDocumentSourceResolver } from '../app/envelope-document-source.resolver.js';
import { EsignObjectStorageDocumentAdapter } from '../app/esign-object-storage-document.adapter.js';
import { SignArtifactStore } from '../app/custody/sign-artifact-store.js';

const TAG = '[form-covered]';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface FormCoveredArgs {
  readonly tenant_id?: string;
  readonly envelope_ids: readonly string[];
}

export function parseFormCoveredArgs(argv: readonly string[]): FormCoveredArgs {
  let tenant_id: string | undefined;
  const envelope_ids: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const v = argv[i + 1];
    if (a === '--tenant' && v !== undefined) {
      if (!UUID.test(v)) throw new Error(`--tenant must be a UUID (got "${v}")`);
      tenant_id = v;
      i += 1;
    } else if (a === '--envelope' && v !== undefined) {
      if (!UUID.test(v)) throw new Error(`--envelope must be a UUID (got "${v}")`);
      envelope_ids.push(v);
      i += 1;
    } else {
      throw new Error(`unknown argument "${a}"`);
    }
  }
  return { ...(tenant_id !== undefined ? { tenant_id } : {}), envelope_ids };
}

export interface FormCoveredRow {
  readonly tenant_id: string;
  readonly envelope_id: string;
  readonly envelope_document_id: string;
  readonly completed_at: Date | null;
  readonly source: { source_mode: 'OWNED' | 'CORE_REF'; document_ref: string | null; document_revision_ref: string | null; source_object_key: string | null };
}

export interface FormCoveredFinding extends FormCoveredRow {
  readonly widgets: number;
  readonly signed: boolean;
  readonly error?: string;
}

/** The scan itself (source reader injected): every document whose source has widgets, plus read failures. */
export async function scanFormCovered(
  rows: readonly FormCoveredRow[],
  readSource: (c: FormCoveredRow) => Promise<Uint8Array>,
): Promise<{ checked: number; affected: FormCoveredFinding[]; failed: FormCoveredFinding[] }> {
  const affected: FormCoveredFinding[] = [];
  const failed: FormCoveredFinding[] = [];
  for (const c of rows) {
    try {
      const { widgets, signed } = await formWidgetCount(await readSource(c));
      if (widgets > 0) affected.push({ ...c, widgets, signed });
    } catch (e) {
      failed.push({ ...c, widgets: 0, signed: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { checked: rows.length, affected, failed };
}

async function executedRows(prisma: PrismaService, args: FormCoveredArgs): Promise<FormCoveredRow[]> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
      const executed = await tx.executedDocument.findMany({
        where: {
          purged_at: null,
          ...(args.tenant_id !== undefined ? { tenant_id: args.tenant_id } : {}),
          ...(args.envelope_ids.length > 0 ? { envelope_id: { in: [...args.envelope_ids] } } : {}),
        },
        select: { tenant_id: true, envelope_id: true, envelope_document_id: true },
      });
      const docs = new Map(
        (await tx.envelopeDocument.findMany({ where: { id: { in: executed.map((e) => e.envelope_document_id) } } })).map((d) => [d.id, d]),
      );
      const envs = new Map(
        (await tx.signatureEnvelope.findMany({ where: { id: { in: [...new Set(executed.map((e) => e.envelope_id))] }, status: 'COMPLETED' }, select: { id: true, completed_at: true } })).map((e) => [e.id, e]),
      );
      const out: FormCoveredRow[] = [];
      for (const e of executed) {
        const d = docs.get(e.envelope_document_id);
        const env = envs.get(e.envelope_id);
        if (d === undefined || env === undefined) continue;
        out.push({
          tenant_id: e.tenant_id,
          envelope_id: e.envelope_id,
          envelope_document_id: e.envelope_document_id,
          completed_at: env.completed_at,
          source: { source_mode: d.source_mode === 'OWNED' ? 'OWNED' : 'CORE_REF', document_ref: d.document_ref, document_revision_ref: d.document_revision_ref, source_object_key: d.source_object_key },
        });
      }
      return out;
    },
    { timeout: 60_000 },
  );
}

async function main(): Promise<void> {
  const url = process.env['DATABASE_URL'];
  if (!url) {
    console.error(`${TAG} FATAL: set DATABASE_URL.`);
    process.exit(2);
  }
  const args = parseFormCoveredArgs(process.argv.slice(2));
  const objectStorage = new ObjectStorageService(new S3ClientFactory(), createAramoLogger(ObjectStorageService.name));
  const source = new EnvelopeDocumentSourceResolver(
    new DocumentSourceHttpAdapter(),
    new EsignObjectStorageDocumentAdapter(objectStorage, SignArtifactStore.fromEnv(process.env)),
  );
  const prisma = new PrismaService(url);
  await prisma.$connect();
  try {
    const list = await executedRows(prisma, args);
    const report = await scanFormCovered(list, (c) => source.getSourcePdf({ tenant_id: c.tenant_id, ...c.source }));
    for (const f of report.affected) {
      console.log(
        `${TAG} AFFECTED tenant=${f.tenant_id} envelope=${f.envelope_id} document=${f.envelope_document_id} completed_at=${f.completed_at?.toISOString() ?? '-'} widgets=${f.widgets}${f.signed ? ' SIGNED_FORM' : ''}`,
      );
    }
    for (const f of report.failed) console.log(`${TAG} UNREADABLE tenant=${f.tenant_id} envelope=${f.envelope_id} document=${f.envelope_document_id} (${f.error})`);
    console.log(`${TAG} checked=${report.checked} affected_documents=${report.affected.length} affected_envelopes=${new Set(report.affected.map((f) => f.envelope_id)).size} unreadable=${report.failed.length}`);
    process.exitCode = report.failed.length === 0 ? 0 : 1;
  } finally {
    await prisma.onModuleDestroy();
  }
}

if (process.argv[1] !== undefined && /form-covered-inventory\.(ts|js)$/.test(process.argv[1])) {
  main().catch((err: unknown) => {
    console.error(`${TAG} FATAL: ${(err as Error).message}`);
    process.exit(2);
  });
}

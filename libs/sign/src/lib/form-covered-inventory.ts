import { type PrismaService } from './prisma/prisma.service.js';

// FORM-FLATTEN-1 (Aramo-Sign-Form-Flatten-1-Directive-v1_0-LOCKED) FF-4 — the READ-ONLY rows the
// re-issue list scans: every executed (not purged) document of a COMPLETED envelope, with the
// coordinates of its stored source. One READ ONLY transaction; writes nothing. The source
// bytes are read and checked by the sign-service ops command (form-covered-inventory).

export interface FormCoveredRow {
  readonly tenant_id: string;
  readonly envelope_id: string;
  readonly envelope_document_id: string;
  readonly completed_at: Date | null;
  readonly source: {
    readonly source_mode: 'OWNED' | 'CORE_REF';
    readonly document_ref: string | null;
    readonly document_revision_ref: string | null;
    readonly source_object_key: string | null;
  };
}

export async function findFormCoveredRows(
  prisma: PrismaService,
  filter: { readonly tenant_id?: string; readonly envelope_ids: readonly string[] },
): Promise<FormCoveredRow[]> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
      const executed = await tx.executedDocument.findMany({
        where: {
          purged_at: null,
          ...(filter.tenant_id !== undefined ? { tenant_id: filter.tenant_id } : {}),
          ...(filter.envelope_ids.length > 0 ? { envelope_id: { in: [...filter.envelope_ids] } } : {}),
        },
        select: { tenant_id: true, envelope_id: true, envelope_document_id: true },
      });
      const docs = new Map(
        (await tx.envelopeDocument.findMany({ where: { id: { in: executed.map((e) => e.envelope_document_id) } } })).map((d) => [d.id, d]),
      );
      const envs = new Map(
        (
          await tx.signatureEnvelope.findMany({
            where: { id: { in: [...new Set(executed.map((e) => e.envelope_id))] }, status: 'COMPLETED' },
            select: { id: true, completed_at: true },
          })
        ).map((e) => [e.id, e]),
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
          source: {
            source_mode: d.source_mode === 'OWNED' ? 'OWNED' : 'CORE_REF',
            document_ref: d.document_ref,
            document_revision_ref: d.document_revision_ref,
            source_object_key: d.source_object_key,
          },
        });
      }
      return out;
    },
    { timeout: 60_000 },
  );
}

import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/identity-verification/identity-gate.js', () => ({ assertIdentityVerificationCleared: vi.fn(async () => undefined) }));
vi.mock('../lib/regulated/qes-guard.js', () => ({ assertQesSatisfied: vi.fn(async () => undefined) }));

import { SignatureFieldValueRefusedError } from '../lib/domain/errors.js';
import { EsignService, type SessionContext } from '../lib/esign.service.js';

// TEXT-FIT-1 (Aramo-Sign-Text-Fit-1-Directive-v1_0-LOCKED) TF-3 — fillField refuses a typed text
// the signed PDF would cut (text_does_not_fit) using the field's stored box and font size; the
// same value fits a bigger box; completion refuses a held value saved before the rule. The stub
// transaction is the FIELD-PARITY-2 conditional-fill spec's (the gates are the integration specs').

const ctx: SessionContext = { session_id: 'sess-1', tenant_id: 't1', envelope_id: 'e1', signer_id: 's1' };
type Row = Record<string, unknown> & { id: string };

function engine(fields: Row[]) {
  const rows = fields.map((f) => ({ field_type: 'TEXT', required: false, value: null, filled_at: null, name_mode: null, group_key: null, group_rule: null, min_selected: null, signer_id: 's1', field_key: null, condition: null, sender_filled: false, read_only: false, validation: null, options: null, signature_method: null, width: null, height: null, font_size: null, ...f }));
  const byId = (id: string) => rows.find((r) => r.id === id);
  const tx = {
    signatureField: {
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) => byId(where.id) ?? null),
      findMany: vi.fn(async () => rows.map((r) => ({ ...r }))),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => Object.assign(byId(where.id) ?? {}, data)),
      updateMany: vi.fn(async ({ where, data }: { where: { id?: { in?: string[]; not?: string }; group_key?: string; field_type?: string }; data: Record<string, unknown> }) => {
        for (const r of rows) {
          const id = where.id;
          if (id?.in !== undefined && !id.in.includes(r.id)) continue;
          if (id?.not !== undefined && (r.id === id.not || r['group_key'] !== where.group_key || r['field_type'] !== where.field_type)) continue;
          Object.assign(r, data);
        }
        return { count: 0 };
      }),
    },
    signatureEnvelope: {
      findFirst: vi.fn(async () => ({ signer_date_format: 'YYYY-MM-DD' })),
      findFirstOrThrow: vi.fn(async () => ({ routing_mode: 'PARALLEL' })),
    },
    // Public API Phase 1 (R-4) — the recipient-signed event goes to the outbox in the same transaction.
    outboxEvent: { create: vi.fn(async () => ({})) },
    signer: {
      update: vi.fn(async () => ({})),
      findFirstOrThrow: vi.fn(async () => ({ name: 'Alex Signer' })),
      findMany: vi.fn(async () => [
        { id: 's1', status: 'SIGNED', recipient_kind: 'SIGNER', signing_order: 1, witness_for_signer_id: null },
        { id: 's2', status: 'PENDING', recipient_kind: 'SIGNER', signing_order: 2, witness_for_signer_id: null },
      ]),
    },
    signingSession: { update: vi.fn(async () => ({})) },
  };
  const prisma = { $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) };
  const repo = { lockSignableEnvelope: vi.fn(async () => 'IN_PROGRESS'), appendEvent: vi.fn(async () => 'ev-1') };
  const svc = new EsignService(prisma as never, repo as never, {} as never);
  const gates = svc as unknown as Record<string, unknown>;
  gates['assertLiveSession'] = vi.fn(async () => ({ origin: null, host_user_id: null, authenticated_user_id: null }));
  gates['assertEligible'] = vi.fn(async () => undefined);
  gates['assertAccessCodeCleared'] = vi.fn(async () => undefined);
  gates['hasAcceptedDisclosure'] = vi.fn(async () => true);
  gates['profileNameFor'] = vi.fn(async () => 'Alex Signer');
  return { svc, rows, byId };
}

const now = new Date('2026-11-23T12:00:00Z');
const sig = { id: 'sig', field_type: 'SIGNATURE', required: true, value: 'data:image/png;base64,AA', filled_at: now };

const lines = (n: number) => Array.from({ length: n }, (_, i) => `Discussion point ${i + 1}`).join('\n');

describe('TEXT-FIT-1 TF-3 — fill', () => {
  it('refuses a typed text too long for its box, and keeps nothing', async () => {
    const { svc, byId } = engine([sig, { id: 'notes', field_type: 'MULTILINE_TEXT', width: 300, height: 60 }]);
    await expect(svc.fillField(ctx, 'notes', { value: lines(30) })).rejects.toMatchObject({ reason: 'text_does_not_fit' });
    await expect(svc.fillField(ctx, 'notes', { value: lines(30) })).rejects.toBeInstanceOf(SignatureFieldValueRefusedError);
    expect(byId('notes')).toMatchObject({ value: null });
  });

  it('stores the same value in a box that holds it', async () => {
    const { svc, byId } = engine([sig, { id: 'notes', field_type: 'MULTILINE_TEXT', width: 500, height: 500 }]);
    await svc.fillField(ctx, 'notes', { value: lines(30) });
    expect(byId('notes')).toMatchObject({ value: lines(30) });
  });

  it('a fixed font size (S-7) is honoured: no shrinking to make it fit', async () => {
    const { svc } = engine([sig, { id: 't', field_type: 'TEXT', width: 300, height: 40, font_size: 14 }]);
    await expect(svc.fillField(ctx, 't', { value: lines(3) })).rejects.toMatchObject({ reason: 'text_does_not_fit' });
  });

  it('a legacy row with no box has no fit rule', async () => {
    const { svc, byId } = engine([sig, { id: 'old', field_type: 'MULTILINE_TEXT' }]);
    await svc.fillField(ctx, 'old', { value: lines(30) });
    expect(byId('old')).toMatchObject({ value: lines(30) });
  });
});

describe('TEXT-FIT-1 TF-3 — completion', () => {
  it('refuses a held value saved before the rule that no longer fits, naming the field', async () => {
    const { svc } = engine([sig, { id: 'notes', field_type: 'MULTILINE_TEXT', width: 300, height: 60, value: lines(30), filled_at: now }]);
    await expect(svc.completeSigner(ctx)).rejects.toMatchObject({ reason: 'text_does_not_fit', fieldId: 'notes' });
  });

  it('a sender-filled value is the sender\'s: it never blocks the signer', async () => {
    const { svc } = engine([sig, { id: 'pre', field_type: 'MULTILINE_TEXT', width: 300, height: 60, value: lines(30), filled_at: now, sender_filled: true, read_only: true }]);
    await expect(svc.completeSigner(ctx)).resolves.toBeDefined();
  });
});

import type { RenderBlock } from '@aramo/documents-rendering';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/identity-verification/identity-gate.js', () => ({ assertIdentityVerificationCleared: vi.fn(async () => undefined) }));

import { SIGNER_VALUES_REUSED_EVENT, reusedValuesCertificateLine, signerValuesReusedPayload } from '../lib/domain/reuse-values.js';
import { EsignService, type SessionContext } from '../lib/esign.service.js';
import { ExecutionService } from '../lib/execution.service.js';
import { SignerReuseValuesRepository, reuseSignerMatch, reuseSourceWhere } from '../lib/signer-reuse-values.repository.js';

// SIGN-REUSE-VALUES-1 (LOCKED 683e3565) — the source choice (§3), the ledger event (L-3, keys
// only) and the certificate line. The matching rule is @aramo/sign-client's (its own tests); who
// gets an offer is sign-service's (signer-reuse-values.spec.ts). Stub reads: the queries
// themselves run against Postgres in CI only through the existing signer-view integration specs.

const ctx: SessionContext = { session_id: 'sess-1', tenant_id: 'tenant-a', envelope_id: 'env-now', signer_id: 'sg-now' };
const USER = '11111111-1111-4111-8111-111111111111';
const SOURCE = '22222222-2222-4222-8222-222222222222';
const completed = new Date('2026-11-12T15:00:00.000Z');
const filled = new Date('2026-11-12T14:00:00.000Z');

describe('§3 — the source envelope filter', () => {
  it('same tenant, same template, COMPLETED, not this envelope, not purged, this account signed', () => {
    const where = reuseSourceWhere(ctx, 'tpl-1', USER, 'sam@example.com');
    expect(where).toMatchObject({
      tenant_id: 'tenant-a',
      template_ref: 'tpl-1',
      status: 'COMPLETED',
      id: { not: 'env-now' },
      completed_at: { not: null },
      OR: [{ purge_state: null }, { purge_state: { not: 'EXECUTED' } }],
    });
    expect(where.signers.some).toEqual(reuseSignerMatch(USER, 'sam@example.com'));
  });

  it('"this account was the signer": SIGNED, a signing recipient, bound / inbox-bound / SELF session / verified email', () => {
    const m = reuseSignerMatch(USER, 'sam@example.com');
    expect(m.status).toBe('SIGNED');
    expect(m.recipient_kind).toEqual({ in: ['SIGNER', 'WITNESS'] });
    expect(m.OR).toEqual([
      { bound_user_id: USER },
      { recipient_bindings: { some: { user_id: USER, revoked_at: null } } },
      { sessions: { some: { origin: 'SELF', authenticated_user_id: USER } } },
      { email: { equals: 'sam@example.com', mode: 'insensitive' } },
    ]);
  });

  it('without a verified email, the email branch is absent (never an unverified email match)', () => {
    expect(reuseSignerMatch(USER, null).OR).toHaveLength(3);
  });
});

function repoWith(opts: { template_ref?: string | null; source?: Record<string, unknown> | null; verifiedUser?: string | null } = {}) {
  const sourceRows = [
    { field_key: 'addr', field_type: 'TEXT', value: '12 Main St', filled_at: filled, sender_filled: false, read_only: false },
    { field_key: 'never', field_type: 'TEXT', value: 'stale', filled_at: null, sender_filled: false, read_only: false },
  ];
  const targetRows = [{ id: 'f-addr', field_key: 'addr', field_type: 'TEXT', name_mode: null, sender_filled: false, read_only: false, validation: null, options: null, condition: null, value: null, filled_at: null }];
  const envelopeFindFirst = vi.fn(async (args: { where: { id?: unknown } }) => {
    if (args.where.id === ctx.envelope_id) return opts.template_ref === undefined ? { template_ref: 'tpl-1', documents: [{ title: 'Incorporation Checklist' }] } : { template_ref: opts.template_ref, documents: [] };
    return opts.source === undefined ? { id: SOURCE, completed_at: completed, purge_state: null, signers: [{ id: 'sg-old' }] } : opts.source;
  });
  const fieldFindMany = vi.fn(async (args: { where: { signer_id: unknown } }) => (args.where.signer_id === ctx.signer_id ? targetRows : sourceRows));
  const prisma = {
    signatureEnvelope: { findFirst: envelopeFindFirst },
    signatureField: { findMany: fieldFindMany },
  };
  // D-7(b) R-6 — the account's email (org-service users/by-id, the account's own tenant) and its verification
  // (the verified-email port) come through the repository's ports.
  const org = { activeUserEmail: vi.fn(async () => 'Sam@Example.com') };
  const verified = { verifiedUserByEmail: vi.fn(async () => (opts.verifiedUser === null ? null : { user_id: opts.verifiedUser ?? USER, tenant_id: 'tenant-own' })) };
  return { repo: new SignerReuseValuesRepository(prisma as never, org as never, verified as never), envelopeFindFirst, fieldFindMany, org, verified };
}

describe('§3 — SignerReuseValuesRepository.sourceFor', () => {
  it('the latest completed envelope (completed_at desc); source values only where filled; the caller’s own target fields', async () => {
    const { repo, envelopeFindFirst, fieldFindMany, org, verified } = repoWith();
    const read = await repo.sourceFor(ctx, USER, 'tenant-own');
    // The account is read under its OWN tenant; the email it holds is what gets verified.
    expect(org.activeUserEmail).toHaveBeenCalledWith({ tenant_id: 'tenant-own', user_id: USER });
    expect(verified.verifiedUserByEmail).toHaveBeenCalledWith('Sam@Example.com');
    expect(read).toEqual({
      source_envelope_id: SOURCE,
      source_completed_at: completed,
      template_name: 'Incorporation Checklist',
      source_fields: [
        { field_key: 'addr', field_type: 'TEXT', value: '12 Main St', sender_filled: false, read_only: false },
        { field_key: 'never', field_type: 'TEXT', value: null, sender_filled: false, read_only: false },
      ],
      target_fields: [{ field_id: 'f-addr', field_key: 'addr', field_type: 'TEXT', name_mode: null, sender_filled: false, read_only: false, validation: null, options: null, condition: null, value: null }],
    });
    const sourceCall = envelopeFindFirst.mock.calls[1]?.[0] as { where: unknown; orderBy: unknown };
    expect(sourceCall.where).toEqual(reuseSourceWhere(ctx, 'tpl-1', USER, 'sam@example.com'));
    expect(sourceCall.orderBy).toEqual([{ completed_at: 'desc' }, { id: 'desc' }]);
    // Source fields: only the matched signers' own, on the source envelope (never another recipient's).
    expect(fieldFindMany.mock.calls[0]?.[0]).toMatchObject({ where: { tenant_id: 'tenant-a', signer_id: { in: ['sg-old'] }, envelope_document: { envelope_id: SOURCE } } });
    expect(fieldFindMany.mock.calls[1]?.[0]).toMatchObject({ where: { tenant_id: 'tenant-a', signer_id: 'sg-now', envelope_document: { envelope_id: 'env-now' } } });
  });

  it('an envelope not made from a template: nothing, and no source query', async () => {
    const { repo, envelopeFindFirst } = repoWith({ template_ref: null });
    expect(await repo.sourceFor(ctx, USER, 'tenant-own')).toBeNull();
    expect(envelopeFindFirst).toHaveBeenCalledTimes(1);
  });

  it('no qualifying envelope: nothing', async () => {
    const { repo } = repoWith({ source: null });
    expect(await repo.sourceFor(ctx, USER, 'tenant-own')).toBeNull();
  });

  it('a purged source (isPurgeExecuted) is never used, whatever the query returned', async () => {
    const { repo } = repoWith({ source: { id: SOURCE, completed_at: completed, purge_state: 'EXECUTED', signers: [{ id: 'sg-old' }] } });
    expect(await repo.sourceFor(ctx, USER, 'tenant-own')).toBeNull();
  });

  it('a queued (not yet executed) purge still offers', async () => {
    const { repo } = repoWith({ source: { id: SOURCE, completed_at: completed, purge_state: 'QUEUED', signers: [{ id: 'sg-old' }] } });
    expect(await repo.sourceFor(ctx, USER, 'tenant-own')).not.toBeNull();
  });

  it('an email verified for ANOTHER account never matches by email', async () => {
    const { repo, envelopeFindFirst } = repoWith({ verifiedUser: '33333333-3333-4333-8333-333333333333' });
    await repo.sourceFor(ctx, USER, 'tenant-own');
    const where = (envelopeFindFirst.mock.calls[1]?.[0] as { where: { signers: { some: { OR: unknown[] } } } }).where;
    expect(where.signers.some.OR).toHaveLength(3);
  });

  it('D-7(b) R-6 — an inactive, deactivated or unknown account (no email from org-service) never matches by email, and nothing is verified', async () => {
    const { repo, envelopeFindFirst, org, verified } = repoWith();
    org.activeUserEmail.mockResolvedValueOnce(null as never);
    await repo.sourceFor(ctx, USER, 'tenant-own');
    const where = (envelopeFindFirst.mock.calls[1]?.[0] as { where: { signers: { some: { OR: unknown[] } } } }).where;
    expect(where.signers.some.OR).toHaveLength(3);
    expect(verified.verifiedUserByEmail).not.toHaveBeenCalled();
  });
});

describe('L-3 — SIGNER_VALUES_REUSED (keys only, never values)', () => {
  it('the payload carries the source, the count and the keys; values are dropped', () => {
    const p = signerValuesReusedPayload({ source_envelope_id: SOURCE, source_completed_at: completed, values: [{ field_key: 'addr', value: '12 Main St' } as { field_key: string }] });
    expect(p).toEqual({ source_envelope_id: SOURCE, source_completed_at: completed.toISOString(), field_count: 1, field_keys: ['addr'] });
    expect(JSON.stringify(p)).not.toContain('12 Main St');
  });

  it('recordSignerValuesReused appends one SIGNER event under the envelope lock, after the gates', async () => {
    const tx = {};
    const prisma = { $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) };
    const repo = { lockSignableEnvelope: vi.fn(async () => 'IN_PROGRESS'), appendEvent: vi.fn(async () => 'h') };
    const svc = new EsignService(prisma as never, repo as never, {} as never);
    const gates = svc as unknown as Record<string, unknown>;
    gates['assertLiveSession'] = vi.fn(async () => ({}));
    gates['assertEligible'] = vi.fn(async () => undefined);
    gates['assertAccessCodeCleared'] = vi.fn(async () => undefined);
    gates['hasAcceptedDisclosure'] = vi.fn(async () => true);
    await svc.recordSignerValuesReused(ctx, { source_envelope_id: SOURCE, source_completed_at: completed.toISOString(), field_count: 2, field_keys: ['addr', 'zip'] }, { ip_address: '10.0.0.1' });
    expect(repo.lockSignableEnvelope).toHaveBeenCalledWith(tx, 'tenant-a', 'env-now');
    expect(repo.appendEvent).toHaveBeenCalledTimes(1);
    expect(repo.appendEvent).toHaveBeenCalledWith(tx, {
      tenant_id: 'tenant-a',
      envelope_id: 'env-now',
      signer_id: 'sg-now',
      event_type: SIGNER_VALUES_REUSED_EVENT,
      actor_type: 'SIGNER',
      actor_ref: 'sg-now',
      payload: { source_envelope_id: SOURCE, source_completed_at: completed.toISOString(), field_count: 2, field_keys: ['addr', 'zip'] },
      ip_address: '10.0.0.1',
      user_agent: undefined,
    });
  });

  it('refused without the accepted disclosure (nothing appended)', async () => {
    const prisma = { $transaction: async (fn: (t: unknown) => Promise<unknown>) => fn({}) };
    const repo = { lockSignableEnvelope: vi.fn(async () => 'IN_PROGRESS'), appendEvent: vi.fn(async () => 'h') };
    const svc = new EsignService(prisma as never, repo as never, {} as never);
    const gates = svc as unknown as Record<string, unknown>;
    gates['assertLiveSession'] = vi.fn(async () => ({}));
    gates['assertEligible'] = vi.fn(async () => undefined);
    gates['assertAccessCodeCleared'] = vi.fn(async () => undefined);
    gates['hasAcceptedDisclosure'] = vi.fn(async () => false);
    await expect(svc.recordSignerValuesReused(ctx, { source_envelope_id: SOURCE, source_completed_at: completed.toISOString(), field_count: 0, field_keys: [] })).rejects.toThrow();
    expect(repo.appendEvent).not.toHaveBeenCalled();
  });
});

describe('L-3 — the certificate line', () => {
  it('the wording, with the short envelope id and the completion date', () => {
    expect(reusedValuesCertificateLine({ source_envelope_id: SOURCE, source_completed_at: completed.toISOString(), field_count: 1, field_keys: ['addr'] })).toBe(
      "Pre-filled from envelope 22222222 (completed 2026-11-12) at the signer's choice; values reviewed before signing.",
    );
    expect(reusedValuesCertificateLine(null)).toBeNull();
    expect(reusedValuesCertificateLine({ field_keys: [] })).toBeNull();
  });

  async function certificateTexts(events: Array<{ signer_id: string | null; payload: unknown }>): Promise<string[]> {
    const empty = { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null), findUnique: vi.fn(async () => null) };
    const signatureEvent = {
      ...empty,
      findMany: vi.fn(async (args: { where: { event_type?: string } }) => (args.where.event_type === SIGNER_VALUES_REUSED_EVENT ? events : [])),
    };
    const prisma = new Proxy({}, { get: (_t, k) => (k === 'signatureEvent' ? signatureEvent : empty) });
    const svc = new ExecutionService(prisma as never, {} as never, {} as never, {} as never);
    const full = {
      subject: 'S',
      completed_at: completed,
      signer_date_format: null,
      documents: [{ id: 'd1', fields: [] }],
      signers: [
        { id: 'sg-now', name: 'Sam', email: 'sam@example.com', status: 'SIGNED', signed_at: null, witness_for_signer_id: null, delegated_at: null, access_code_hash: null },
        { id: 'sg-2', name: 'Lee', email: 'lee@example.com', status: 'SIGNED', signed_at: null, witness_for_signer_id: null, delegated_at: null, access_code_hash: null },
      ],
    };
    const blocksFor = await (svc as unknown as { certificateBlocks: (...a: unknown[]) => Promise<(h: string) => RenderBlock[]> }).certificateBlocks('t1', 'e1', full, [], new Map(), new Map(), null);
    return blocksFor('h').map((b) => ('text' in b ? String(b.text) : ''));
  }

  it('the line sits under the signer who chose it, and only there', async () => {
    const texts = await certificateTexts([{ signer_id: 'sg-now', payload: { source_envelope_id: SOURCE, source_completed_at: completed.toISOString(), field_count: 1, field_keys: ['addr'] } }]);
    const sam = texts.indexOf('Sam <s***@example.com> — SIGNED');
    const lee = texts.indexOf('Lee <l***@example.com> — SIGNED');
    expect(texts[sam + 1]).toBe("Pre-filled from envelope 22222222 (completed 2026-11-12) at the signer's choice; values reviewed before signing.");
    expect(texts.filter((t) => t.startsWith('Pre-filled'))).toHaveLength(1);
    expect(lee).toBeGreaterThan(sam + 1);
  });

  it('no event: no line', async () => {
    expect((await certificateTexts([])).some((t) => t.startsWith('Pre-filled'))).toBe(false);
  });
});

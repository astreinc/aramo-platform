import { describe, expect, it } from 'vitest';
import { DisabledSmsAdapter } from '@aramo/identity-contracts';

import { PersonalRiskService, type PersonalRiskAuditEvent } from '../lib/personal/personal-risk.service.js';

// PHONE-AT-SIGNUP-1 (LOCKED) B3 — moved from libs/identity/src/tests/phone-at-signup-1.spec.ts with
// PersonalRiskService (D-7(b) S4b: the Personal risk state is Sign's).

const NOW = new Date('2026-12-10T12:00:00Z');

// ── B3 — the send-time phone step never sends an account to review for lack of SMS ──

function riskPrisma(rows: Record<string, unknown>[]) {
  const audits: Record<string, unknown>[] = [];
  const tenantRiskState = {
    findUnique: async ({ where }: { where: { tenant_id: string } }) => {
      const r = rows.find((x) => x['tenant_id'] === where.tenant_id);
      return r === undefined ? null : { ...r };
    },
    update: async ({ where, data }: { where: { tenant_id: string }; data: Record<string, unknown> }) => {
      const r = rows.find((x) => x['tenant_id'] === where.tenant_id) as Record<string, unknown>;
      Object.assign(r, data);
      return { ...r };
    },
  };
  // D-7(b) S4b — the risk events go to org-service's audit ledger through the PERSONAL_RISK_AUDIT port.
  const audit = { record: async (e: PersonalRiskAuditEvent) => void audits.push({ ...e, event_payload: e.payload }) };
  const tx = { tenantRiskState };
  return { prisma: { ...tx, $transaction: async <T>(fn: (t: typeof tx) => Promise<T>) => fn(tx) }, audit, audits };
}

const riskRow = (over: Record<string, unknown> = {}) => ({
  tenant_id: 't-1',
  state: 'clear',
  step_up_required: true,
  review_pending: false,
  phone_e164: null,
  phone_verified_at: null,
  restricted_until: null,
  reason: 'young_account_first_send_several_recipients',
  decided_by: null,
  step_up_cleared_by: null,
  created_at: NOW,
  updated_at: NOW,
  step_up_code_hash: null,
  step_up_code_expires_at: null,
  ...over,
});

describe('B3 — an unreachable number at the send-time step', () => {
  it('is recorded UNVERIFIED, the step is waived (no review), and the waiver is kept as evidence', async () => {
    const rows = [riskRow()];
    const f = riskPrisma(rows);
    const view = await new PersonalRiskService(f.prisma as never, f.audit, new DisabledSmsAdapter()).recordUnreachablePhone('t-1', '+919876543210', 'step_up_phone_unreachable', NOW);
    expect(view).toMatchObject({ state: 'clear', step_up_required: false, phone_e164: '+919876543210', phone_verified_at: null });
    expect(f.audits).toHaveLength(1);
    expect(f.audits[0]).toMatchObject({ event_type: 'identity.personal.risk.step_up_required', event_payload: { waived: 'no_sms', sms_available: false, phone_unreachable: true } });
    expect(f.audits.some((a) => a['event_type'] === 'identity.personal.risk.review_flagged')).toBe(false);
  });

  it('never replaces a verified number', async () => {
    const rows = [riskRow({ phone_e164: '+12025550101', phone_verified_at: NOW, step_up_required: false })];
    const r = riskPrisma(rows);
    const view = await new PersonalRiskService(r.prisma as never, r.audit, new DisabledSmsAdapter()).recordUnreachablePhone('t-1', '+919876543210', 'x', NOW);
    expect(view).toMatchObject({ phone_e164: '+12025550101', phone_verified_at: NOW });
  });
});

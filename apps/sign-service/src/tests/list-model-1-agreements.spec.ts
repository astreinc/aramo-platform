// LIST-MODEL-1 (LOCKED 2026-12-10) LM-1 — the Agreements list: the server merges sent and
// received, applies the one list model, pages and counts.
import { describe, expect, it, vi } from 'vitest';
import type { AuthContextType } from '@aramo/auth';

import { AGREEMENTS_SENT_BOUND, AgreementsService } from '../app/sender/agreements.service.js';

const AUTH = { sub: 'u-me', tenant_id: 't1', scopes: ['sign:envelope:read'] } as unknown as AuthContextType;
const NOW = new Date('2026-12-10T15:00:00.000Z');
const ago = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();

const sent = (id: string, status: string, over: Record<string, unknown> = {}) => ({
  id,
  subject: `Sent ${id}`,
  status,
  created_at: ago(5),
  sent_at: status === 'DRAFT' ? null : ago(4),
  completed_at: null,
  last_activity_at: ago(1),
  recipients: [{ name: 'Raju', email: 'raju@example.com', status: 'PENDING', recipient_kind: 'SIGNER' }],
  envelope_id: id,
  ...over,
});
const recv = (id: string, envelope_status: string, over: Record<string, unknown> = {}) => ({
  id,
  subject: `Received ${id}`,
  envelope_status,
  my_status: 'PENDING',
  can_sign: false,
  sent_at: ago(3),
  ...over,
});

function service(sentItems: unknown[], inbox: unknown = {}) {
  const sentList = vi.fn(async () => ({ items: sentItems, counts: {} }));
  const inboxList = vi.fn(async () => inbox);
  const svc = new AgreementsService({ list: sentList } as never, { list: inboxList } as never);
  return { svc, sentList, inboxList };
}

describe('GET /v1/sign/sender/agreements', () => {
  it('merges sent and received, newest first, and counts the views', async () => {
    const s = service(
      [sent('a1', 'DRAFT', { last_activity_at: ago(2) }), sent('a2', 'IN_PROGRESS', { last_activity_at: ago(0.5) }), sent('a3', 'COMPLETED')],
      { waiting: [recv('r1', 'SENT', { can_sign: true, sent_at: ago(0.1) })] },
    );
    const page = await s.svc.list(AUTH, {}, 'req', NOW);
    expect(page.items.map((i) => i.key)).toEqual(['r:r1', 's:a2', 's:a3', 's:a1']);
    expect(page.counts).toEqual({ all: 4, drafts: 1, in_progress: 2, completed: 1 });
    expect(s.sentList).toHaveBeenCalledWith(AUTH, { tab: 'all' }, 'req', { limit: AGREEMENTS_SENT_BOUND, facts: true });
  });

  it('applies status, quick view and search together; old ?tab= links still work', async () => {
    const s = service([sent('a1', 'DECLINED'), sent('a2', 'EXPIRED'), sent('a3', 'COMPLETED')], { waiting: [recv('r1', 'SENT', { can_sign: true })] });
    expect((await s.svc.list(AUTH, { status: 'DECLINED,EXPIRED' }, 'req', NOW)).items.map((i) => i.key)).toEqual(['s:a1', 's:a2']);
    expect((await s.svc.list(AUTH, { tab: 'declined_expired' }, 'req', NOW)).total).toBe(2);
    expect((await s.svc.list(AUTH, { quick: 'action_required' }, 'req', NOW)).items.map((i) => i.key)).toEqual(['r:r1']);
    expect((await s.svc.list(AUTH, { q: 'sent a3' }, 'req', NOW)).items.map((i) => i.key)).toEqual(['s:a3']);
  });

  it('Deleted and a folder are locations read from the server’s folders', async () => {
    const s = service([]);
    await s.svc.list(AUTH, { view: 'deleted' }, 'req', NOW);
    expect(s.sentList).toHaveBeenLastCalledWith(AUTH, { tab: 'all', folder: 'deleted' }, 'req', expect.anything());
    expect(s.inboxList).toHaveBeenLastCalledWith(AUTH, 'deleted', 'req');
    await s.svc.list(AUTH, { folder: 'f-1' }, 'req', NOW);
    expect(s.sentList).toHaveBeenLastCalledWith(AUTH, { tab: 'all', folder: 'f-1' }, 'req', expect.anything());
  });

  it('a Sender filter reads that member’s envelopes and hides received items', async () => {
    const s = service([sent('a1', 'SENT')], { waiting: [recv('r1', 'SENT', { can_sign: true })] });
    const page = await s.svc.list(AUTH, { sender: 'u-other' }, 'req', NOW);
    expect(s.sentList).toHaveBeenCalledWith(AUTH, { tab: 'all' }, 'req', { limit: AGREEMENTS_SENT_BOUND, facts: true, createdBy: 'u-other' });
    expect(s.inboxList).not.toHaveBeenCalled();
    expect(page.items.map((i) => i.key)).toEqual(['s:a1']);
  });

  it('pages with an opaque cursor (25 by default; 50 / 100 on request)', async () => {
    const many = Array.from({ length: 60 }, (_, n) => sent(`a${String(n).padStart(2, '0')}`, 'SENT', { last_activity_at: ago(n / 100) }));
    const s = service(many);
    const p1 = await s.svc.list(AUTH, {}, 'req', NOW);
    expect(p1.items).toHaveLength(25);
    expect(p1.total).toBe(60);
    const p3 = await s.svc.list(AUTH, { cursor: (await s.svc.list(AUTH, { cursor: p1.next_cursor ?? '' }, 'req', NOW)).next_cursor ?? '' }, 'req', NOW);
    expect(p3.items).toHaveLength(10);
    expect(p3.next_cursor).toBeNull();
    expect((await s.svc.list(AUTH, { size: '50' }, 'req', NOW)).items).toHaveLength(50);
  });

  it('LM-3 — lists the senders of the envelopes read, once each, by name (the Sender filter)', async () => {
    const s = service([
      sent('a1', 'SENT', { sender_id: 'u-b', sender_name: 'Bala' }),
      sent('a2', 'SENT', { sender_id: 'u-a', sender_name: 'Anu' }),
      sent('a3', 'SENT', { sender_id: 'u-b', sender_name: 'Bala' }),
      sent('a4', 'SENT', { sender_id: 'u-c', sender_name: null, sender_email: 'c@example.com' }),
    ]);
    expect((await s.svc.list(AUTH, {}, 'req', NOW)).senders).toEqual([
      { id: 'u-a', name: 'Anu' },
      { id: 'u-b', name: 'Bala' },
      { id: 'u-c', name: 'c@example.com' },
    ]);
  });
});

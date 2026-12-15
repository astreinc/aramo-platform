import type { OrgPrivacyRequests, OrgPrivacyRequestV1, OrgPrivacySubjectV1 } from './privacy-requests-contract.js';

// TEST SUPPORT ONLY — D-7(b) D-8 + PO ruling H1. The unit specs' OrgPrivacyRequests (sign-service,
// platform-admin): org-service's privacy commands answered in-process from the specs' record / subject
// doubles (the method shapes of the in-process record and subject services they replaced), so a spec
// keeps asserting the record calls it asserted before. Dates become ISO strings, the contact becomes
// `contact_present`, exactly as org-service's wire mapping does. Interim: the S7 shared fake replaces it.

type Rec = Record<string, unknown> & { id: string };
type Fn = (...args: never[]) => unknown;
export interface PrivacyDoubles {
  requests?: Partial<Record<string, Fn>>;
  subjects?: Partial<Record<string, Fn>>;
  /** The org part of the dependency inspection (a)–(d) + hold + cognito_sub. */
  dependencies?: () => Promise<Record<string, unknown>>;
  closeTenant?: () => Promise<boolean>;
  retire?: { deactivate?: () => Promise<{ memberships_deactivated: number; users_deactivated: number }>; complete?: (idp: string) => Promise<Record<string, number>> };
  emailKey?: () => boolean;
}

const iso = (v: unknown): unknown => (v instanceof Date ? v.toISOString() : v);

export function privacyWire(r: Rec): OrgPrivacyRequestV1 {
  return {
    status_label: String(r['status']),
    contact_present: r['contact_email_ciphertext'] !== null && r['contact_email_ciphertext'] !== undefined,
    ...Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'contact_email_hash' && k !== 'contact_email_ciphertext').map(([k, v]) => [k, iso(v)])),
  } as unknown as OrgPrivacyRequestV1;
}

async function call<T>(fn: Fn | undefined, ...args: unknown[]): Promise<T> {
  if (fn === undefined) throw new Error('privacy double not provided');
  return (await (fn as (...a: unknown[]) => unknown)(...args)) as T;
}

/** TEST SUPPORT ONLY — an OrgPrivacyRequests over the specs' doubles. */
export function orgPrivacyFrom(d: PrivacyDoubles): OrgPrivacyRequests {
  const r = d.requests ?? {};
  const s = d.subjects ?? {};
  const one = async (v: Promise<unknown>) => {
    const x = (await v) as Rec | null;
    return x === null || x === undefined ? null : privacyWire(x);
  };
  return {
    create: async (q) => {
      const { request_id: _r, email_proof_id, ...rest } = q;
      const out = (await call<Rec>(r['create'], rest)) as Rec;
      if (email_proof_id != null) await call(r['linkProof'], email_proof_id, out.id);
      return privacyWire(out);
    },
    transition: async (q) => {
      const opts = { ...(q.patch !== undefined ? { patch: q.patch } : {}), ...(q.payload !== undefined ? { payload: q.payload } : {}), ...(q.from !== undefined ? { from: q.from } : {}) };
      return privacyWire(await call<Rec>(r['transition'], q.id, q.to, q.actor, opts));
    },
    recordEvent: async (q) => {
      await call(r['recordEvent'], q.id, q.event_type, q.actor, q.payload ?? {}, ...(q.touch === true ? [{ touch: true }] : []));
      return { id: q.id, recorded: true };
    },
    assign: async (q) => privacyWire(await call<Rec>(r['assign'], q.id, q.operator_id, q.actor, q.request_id)),
    find: async (q) => {
      if (q.id !== undefined) return { request: await one(call(r['findById'], q.id)) };
      const rec = (await call<Rec | null>(r['findByReference'], q.reference)) ?? null;
      if (rec === null) return { request: null };
      if (q.contact_email !== undefined && !(await call<boolean>(r['contactMatches'], rec, q.contact_email))) return { request: null };
      return { request: privacyWire(rec) };
    },
    list: async (q) => {
      if (q.by === 'subject') return { items: ((await call<Rec[]>(r['listForSubject'], q.subject_user_id, q.subject_tenant_id)) ?? []).map(privacyWire) };
      if (q.by === 'open_for_subject') {
        const o = await one(call(r['findOpenForSubject'], q.subject_user_id, q.subject_tenant_id, q.request_type));
        return { items: o === null ? [] : [o] };
      }
      if (q.by === 'executing') return { items: ((await call<Rec[]>(r['listExecuting'], q.product, q.limit)) ?? []).map(privacyWire) };
      const { request_id: _rid, by: _by, ...filter } = q;
      return { items: ((await call<Rec[]>(r['listQueue'], filter)) ?? []).map(privacyWire) };
    },
    events: async (q) => ({ id: q.id, events: ((await call<Rec[]>(r['events'], q.id)) ?? []).map((e) => ({ ...e, created_at: iso(e['created_at']) })) as never }),
    executionAttempts: async (q) => {
      const m = await call<Map<string, { attempts: number; last_failure_at: Date | null; last_error: string | null }>>(r['executionAttempts'], q.ids);
      return { items: [...m.entries()].map(([id, a]) => ({ id, attempts: a.attempts, last_failure_at: a.last_failure_at?.toISOString() ?? null, last_error: a.last_error })) };
    },
    contact: async (q) => ({ id: q.id, contact_email: (await call<string | null>(r['contactEmail'], await call(r['findById'], q.id))) ?? null }),
    availability: async () => ({ email_key: d.emailKey?.() ?? true }),
    proofCount: async (q) => ({ count: await call<number>(r['proofCountSince'], q.email, new Date(q.since)) }),
    issueProof: async (q) => {
      const p = await call<{ token: string; proof_id: string; expires_at: Date }>(r['issueEmailProof'], { email: q.email, request_type: q.request_type, product: q.product });
      return { token: p.token, proof_id: p.proof_id, expires_at: p.expires_at.toISOString() };
    },
    consumeProof: async (q) => {
      const p = await call<Record<string, unknown> | null>(r['consumeEmailProof'], q.token);
      if (p === null) return { kind: 'none' };
      if (p['kind'] === 'repeat') return { kind: 'repeat', request_id: String(p['request_id']) };
      return { kind: 'fresh', proof_id: String(p['proof_id']), email: String(p['email']), request_type: p['request_type'] as never, product: 'SIGN' };
    },
    subject: async (q) => {
      if (q.email !== undefined) {
        const a = await call<{ user_id: string; tenant_id: string } | null>(s['findAccountByEmail'], q.email);
        if (a === null) return { subject: null };
        return { subject: (await call<OrgPrivacySubjectV1 | null>(s['context'], a.user_id, a.tenant_id)) ?? null };
      }
      return { subject: (await call<OrgPrivacySubjectV1 | null>(s['context'], q.user_id, q.tenant_id)) ?? null };
    },
    dependencies: async (q) => ({ user_id: q.user_id, tenant_id: q.tenant_id, ...((await d.dependencies?.()) ?? {}) }) as never,
    closeTenant: async (q) => ({ id: q.id, tenant_closed: (await d.closeTenant?.()) ?? true }),
    retireAccount: async (q) => {
      if (q.step === 'deactivate') return { id: q.id, step: 'deactivate', ...((await d.retire?.deactivate?.()) ?? { memberships_deactivated: 1, users_deactivated: 1 }) };
      return {
        id: q.id,
        step: 'complete',
        ...((await d.retire?.complete?.(q.idp_retirement)) ?? { email_tombstoned: 1, external_identities_removed: 1, external_identity_idps_removed: 0, pending_links_removed: 0 }),
      } as never;
    },
  };
}

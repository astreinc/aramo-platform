import { randomBytes } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import type { AuthContextType } from '@aramo/auth';
import { SignAgentRepository, signBaseUrl } from '@aramo/sign';

import { AgreementsService } from '../sender/agreements.service.js';
import { SenderEnvelopeService } from '../sender/sender-envelope.service.js';
import { SenderTemplatesService } from '../sender/sender-templates.service.js';
import { DEFAULT_SIGN_PUBLIC_URL, digest } from '../integrations/credentials.js';

// Aramo-Sign-MCP-Phase-2-Directive-v1_0-LOCKED R-4 … R-8 — what each MCP tool does. Every tool is
// the workspace rule for the signed-in person (one rule, one place):
//   R-5 visibility    the person's own agreements (AgreementsService — sent and received)
//   R-6 drafts        ordinary workspace drafts (SenderTemplatesService, no API provenance)
//   R-7 confirm       prepare_* returns a summary and a single-use code (10 min, digest only,
//                     bound to the user, envelope, revision and action); send/void require it
//   R-8 copies        a 10-minute link per signed document (digest only), the workspace
//                     download rule applied
//   R-9 send rule     send / remind / void through SenderEnvelopeService (Personal / Terms gates)
// Nothing here reaches a signing session, a signing link or a field value.

const CONFIRMATION_TTL_MS = 10 * 60_000;
const LINK_TTL_MS = 10 * 60_000;
const newCode = (prefix: string): string => `${prefix}${randomBytes(24).toString('base64url')}`;

export interface ToolResult {
  [key: string]: unknown;
}

function refused(requestId: string, reason: string, message: string, status = 409): AramoError {
  return new AramoError(status === 403 ? 'INSUFFICIENT_PERMISSIONS' : 'VALIDATION_ERROR', message, status, { requestId, details: { reason } });
}

// The person-facing view of an envelope (no field values, no links, no tokens).
function summary(d: {
  id: string;
  subject: string;
  status: string;
  revision?: number;
  documents?: { title: string }[];
  recipients?: { id: string; name: string | null; email: string | null; status?: string; recipient_kind?: string | null }[];
}): ToolResult {
  return {
    agreement_id: d.id,
    subject: d.subject,
    status: d.status,
    documents: (d.documents ?? []).map((x) => x.title),
    recipients: (d.recipients ?? []).map((r) => ({ name: r.name, email: r.email, status: r.status ?? null, role: r.recipient_kind ?? 'SIGNER' })),
  };
}

@Injectable()
export class McpToolsService {
  constructor(
    private readonly agreements: AgreementsService,
    private readonly envelopes: SenderEnvelopeService,
    private readonly templates: SenderTemplatesService,
    private readonly agent: SignAgentRepository,
  ) {}

  async list_agreements(auth: AuthContextType, input: { status?: string; waiting_for_others?: boolean; search?: string; cursor?: string }, requestId: string): Promise<ToolResult> {
    const raw: Record<string, unknown> = { view: 'all', date: 'all', size: '25' };
    if (input.status !== undefined) raw['status'] = input.status;
    if (input.waiting_for_others === true) raw['quick'] = 'waiting_for_others';
    if (input.search !== undefined && input.search.trim() !== '') raw['q'] = input.search.trim();
    if (input.cursor !== undefined) raw['cursor'] = input.cursor;
    const page = await this.agreements.list(auth, raw, requestId);
    return {
      agreements: page.items.map((i) => ({ agreement_id: agreementIdOf(i), direction: i.kind === 'sent' ? 'sent by you' : 'sent to you', subject: i.subject, status: i.status, last_activity: i.activity_at })),
      next_cursor: page.next_cursor,
      total: page.total,
    };
  }

  async get_agreement(auth: AuthContextType, input: { agreement_id: string }, requestId: string): Promise<ToolResult> {
    const d = (await this.envelopes.detail(auth, input.agreement_id, requestId)) as unknown as Parameters<typeof summary>[0];
    return summary(d);
  }

  async list_templates(auth: AuthContextType, _input: Record<string, never>, requestId: string): Promise<ToolResult> {
    const out = (await this.templates.list(auth, requestId)) as { items?: { template_id: string; name?: string; title?: string; roles?: { role_key: string; label?: string }[] }[] };
    return {
      templates: (out.items ?? []).map((t) => ({ template_id: t.template_id, name: t.name ?? t.title ?? 'Template', roles: (t.roles ?? []).map((r) => ({ role_key: r.role_key, label: r.label ?? r.role_key })) })),
    };
  }

  async create_draft_from_template(
    auth: AuthContextType,
    input: { template_id: string; subject?: string; recipients: { role_key: string; name: string; email: string }[]; values?: Record<string, string> },
    requestId: string,
  ): Promise<ToolResult> {
    // R-6 — an ordinary workspace draft (no API provenance), so the person can manage it anywhere.
    const created = (await this.templates.createEnvelope(
      auth,
      { template_id: input.template_id, ...(input.subject !== undefined ? { subject: input.subject } : {}), recipients: input.recipients, ...(input.values !== undefined ? { values: input.values } : {}) },
      requestId,
    )) as { envelope_id?: string; id?: string };
    const id = created.envelope_id ?? created.id;
    if (id === undefined) return { created: true };
    const d = (await this.envelopes.detail(auth, id, requestId)) as unknown as Parameters<typeof summary>[0];
    return { ...summary(d), note: 'This is a draft. Nothing has been sent.' };
  }

  async prepare_send(auth: AuthContextType, input: { agreement_id: string }, requestId: string): Promise<ToolResult> {
    const d = (await this.envelopes.detail(auth, input.agreement_id, requestId)) as unknown as Parameters<typeof summary>[0] & { revision: number };
    if (d.status !== 'DRAFT') throw refused(requestId, 'not_draft', 'Only a draft can be sent.');
    const ready = this.envelopes.readiness(d as never) as { ok: boolean; problems?: string[] };
    if (!ready.ok) return { ready: false, problems: ready.problems ?? [] };
    const confirmation = await this.confirm(auth, input.agreement_id, d.revision, 'SEND', null);
    return { ready: true, will_send: summary(d), confirmation, expires_in_seconds: CONFIRMATION_TTL_MS / 1000, next: 'Show this to the person. If they agree, call send_agreement with this confirmation.' };
  }

  async send_agreement(auth: AuthContextType, input: { agreement_id: string; confirmation: string }, requestId: string): Promise<ToolResult> {
    const c = await this.useConfirmation(auth, input.agreement_id, input.confirmation, 'SEND', requestId);
    // R-7 — the revision the person confirmed: a changed draft is refused (412 by the workspace rule).
    await this.envelopes.send(auth, input.agreement_id, {}, requestId, { ip: null, ifMatch: `"${input.agreement_id}.${c.revision}"` });
    const d = (await this.envelopes.detail(auth, input.agreement_id, requestId)) as unknown as Parameters<typeof summary>[0];
    return { sent: true, ...summary(d) };
  }

  async remind_signers(auth: AuthContextType, input: { agreement_id: string }, requestId: string): Promise<ToolResult> {
    const d = (await this.envelopes.remind(auth, input.agreement_id, {}, requestId, { ip: null })) as unknown as Parameters<typeof summary>[0];
    return { reminded: true, ...summary(d) };
  }

  async prepare_void(auth: AuthContextType, input: { agreement_id: string; reason: string }, requestId: string): Promise<ToolResult> {
    const d = (await this.envelopes.detail(auth, input.agreement_id, requestId)) as unknown as Parameters<typeof summary>[0] & { revision: number };
    if (!['SENT', 'IN_PROGRESS'].includes(d.status)) throw refused(requestId, 'not_voidable', 'Only a sent agreement that is not finished can be voided.');
    const confirmation = await this.confirm(auth, input.agreement_id, d.revision, 'VOID', input.reason.trim());
    return {
      will_void: summary(d),
      reason: input.reason.trim(),
      confirmation,
      expires_in_seconds: CONFIRMATION_TTL_MS / 1000,
      next: 'Show this to the person. If they agree, call void_agreement with this confirmation.',
    };
  }

  async void_agreement(auth: AuthContextType, input: { agreement_id: string; confirmation: string }, requestId: string): Promise<ToolResult> {
    const c = await this.useConfirmation(auth, input.agreement_id, input.confirmation, 'VOID', requestId);
    await this.envelopes.void(auth, input.agreement_id, { reason: c.reason ?? '' }, requestId, `"${input.agreement_id}.${c.revision}"`);
    const d = (await this.envelopes.detail(auth, input.agreement_id, requestId)) as unknown as Parameters<typeof summary>[0];
    return { voided: true, ...summary(d) };
  }

  async get_signed_copy_link(auth: AuthContextType, input: { agreement_id: string }, requestId: string): Promise<ToolResult> {
    // R-8 — the workspace download rule (completed, documents not purged) via executed().
    const bundle = (await this.envelopes.executed(auth, input.agreement_id, requestId)) as { documents: { title: string }[] };
    const token = newCode('sgd_');
    await this.agent.createDownloadLink({ token_hash: digest(token), tenant_id: auth.tenant_id, user_id: auth.sub, envelope_id: input.agreement_id, expires_at: new Date(Date.now() + LINK_TTL_MS) });
    const base = (signBaseUrl() ?? DEFAULT_SIGN_PUBLIC_URL).replace(/\/+$/, '');
    return {
      documents: bundle.documents.map((doc, i) => ({ title: doc.title, url: `${base}/v1/sign/api/copies/${token}/${i}` })),
      expires_in_seconds: LINK_TTL_MS / 1000,
    };
  }

  private async confirm(auth: AuthContextType, envelope_id: string, revision: number, action: 'SEND' | 'VOID', reason: string | null): Promise<string> {
    const code = newCode('sgk_');
    await this.agent.createConfirmation({
      token_hash: digest(code),
      tenant_id: auth.tenant_id,
      user_id: auth.sub,
      envelope_id,
      action,
      revision,
      reason,
      expires_at: new Date(Date.now() + CONFIRMATION_TTL_MS),
    });
    return code;
  }

  private async useConfirmation(auth: AuthContextType, envelope_id: string, code: string, action: 'SEND' | 'VOID', requestId: string) {
    const c = await this.agent.useConfirmation(digest(code), new Date());
    if (c === null || c.tenant_id !== auth.tenant_id || c.user_id !== auth.sub || c.envelope_id !== envelope_id || c.action !== action) {
      throw refused(requestId, 'confirmation_invalid', 'The confirmation is not valid any more. Prepare again and ask the person.', 403);
    }
    return c;
  }
}

function agreementIdOf(row: { kind: string; item: unknown }): string | null {
  const item = row.item as { id?: string; envelope_id?: string } | null;
  return item?.envelope_id ?? item?.id ?? null;
}

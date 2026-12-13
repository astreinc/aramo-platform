import { z } from 'zod';

// Aramo-Sign-MCP-Phase-2-Directive-v1_0-LOCKED R-4 — the tools an AI assistant may call, in ONE
// checked-in module (published text: the vocabulary scan covers it; the developers page lists it).
// Every tool acts AS the signed-in person, under that person's own Sign rules. No tool signs, and
// no tool can reach a signing session, a signing link or a field value (R-4; guarded by a test).

export interface McpToolDefinition {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly scope: string;
  readonly destructive: boolean;
  readonly readOnly: boolean;
  readonly input: z.ZodRawShape;
}

const id = z.string().uuid().describe('The agreement id');

export const MCP_TOOLS = [
  {
    name: 'list_agreements',
    title: 'List agreements',
    description: 'Lists the agreements you sent and the ones sent to you, newest first. Filter by status, or ask for the ones waiting for others to sign.',
    scope: 'sign:envelope:read',
    destructive: false,
    readOnly: true,
    input: {
      status: z.enum(['DRAFT', 'SENT', 'IN_PROGRESS', 'COMPLETED', 'DECLINED', 'VOIDED', 'EXPIRED']).optional().describe('Only agreements in this status'),
      waiting_for_others: z.boolean().optional().describe('Only agreements still waiting for someone else to sign'),
      search: z.string().max(200).optional().describe('Words in the subject or a recipient name'),
      cursor: z.string().max(500).optional().describe('The next_cursor of the previous page'),
    },
  },
  {
    name: 'get_agreement',
    title: 'Get an agreement',
    description: 'The status of one agreement: its documents and each recipient’s progress.',
    scope: 'sign:envelope:read',
    destructive: false,
    readOnly: true,
    input: { agreement_id: id },
  },
  {
    name: 'list_templates',
    title: 'List templates',
    description: 'The templates you may start an agreement from, with the roles each one needs.',
    scope: 'sign:envelope:create',
    destructive: false,
    readOnly: true,
    input: {},
  },
  {
    name: 'create_draft_from_template',
    title: 'Create a draft from a template',
    description:
      'Creates a draft agreement from a template, with a recipient for each role. Nothing is sent: the draft stays yours to check, change or send in Aramo Sign.',
    scope: 'sign:envelope:create',
    destructive: false,
    readOnly: false,
    input: {
      template_id: z.string().uuid().describe('The template id from list_templates'),
      subject: z.string().max(200).optional().describe('The agreement subject (the template name if left out)'),
      recipients: z
        .array(z.object({ role_key: z.string().max(100), name: z.string().max(200), email: z.string().email().max(254) }))
        .max(10)
        .describe('One recipient per template role'),
      values: z.record(z.string().max(100), z.string().max(2000)).optional().describe('Values for the template’s fill-in fields'),
    },
  },
  {
    name: 'prepare_send',
    title: 'Prepare to send',
    description:
      'Checks that a draft is ready and returns what will be sent (subject, recipients, documents) with a confirmation code. Show the summary to the person and send only after they agree.',
    scope: 'sign:envelope:send',
    destructive: false,
    readOnly: true,
    input: { agreement_id: id },
  },
  {
    name: 'send_agreement',
    title: 'Send an agreement',
    description: 'Sends the draft for signature, using the confirmation code from prepare_send (valid for 10 minutes, once). Recipients are emailed.',
    scope: 'sign:envelope:send',
    destructive: true,
    readOnly: false,
    input: { agreement_id: id, confirmation: z.string().max(200).describe('The confirmation code from prepare_send') },
  },
  {
    name: 'remind_signers',
    title: 'Remind signers',
    description: 'Emails a reminder to the recipients who have not signed yet (Aramo Sign’s reminder limits apply).',
    scope: 'sign:envelope:send',
    destructive: false,
    readOnly: false,
    input: { agreement_id: id },
  },
  {
    name: 'prepare_void',
    title: 'Prepare to void',
    description: 'Returns what voiding would do, with a confirmation code. Show it to the person and void only after they agree.',
    scope: 'sign:envelope:send',
    destructive: false,
    readOnly: true,
    input: { agreement_id: id, reason: z.string().min(1).max(500).describe('Why the agreement is voided (recipients see it)') },
  },
  {
    name: 'void_agreement',
    title: 'Void an agreement',
    description: 'Voids a sent agreement so it can no longer be signed, using the confirmation code from prepare_void (valid for 10 minutes, once).',
    scope: 'sign:envelope:send',
    destructive: true,
    readOnly: false,
    input: { agreement_id: id, confirmation: z.string().max(200).describe('The confirmation code from prepare_void') },
  },
  {
    name: 'get_signed_copy_link',
    title: 'Get the signed copy',
    description: 'Links to download the signed documents of a completed agreement. Each link works for 10 minutes.',
    scope: 'sign:envelope:read',
    destructive: false,
    readOnly: true,
    input: { agreement_id: id },
  },
] as const satisfies readonly McpToolDefinition[];

export type McpToolName = (typeof MCP_TOOLS)[number]['name'];

export const MCP_SERVER_INFO = { name: 'aramo-sign', title: 'Aramo Sign', version: '1.0.0' } as const;
export const MCP_INSTRUCTIONS =
  'Aramo Sign for the signed-in person. You can find agreements, start drafts from templates, send, remind and void — always as this person and under their Aramo Sign permissions. You can never sign for anyone. Before send_agreement or void_agreement, show the person the summary from prepare_send / prepare_void and wait for their agreement.';

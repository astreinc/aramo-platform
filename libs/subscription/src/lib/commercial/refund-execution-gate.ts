
import {
  REFUND_POLICY_NOT_APPROVED,
  refundExecutionEnabled,
  type CommercialPolicyContent,
  CommercialPolicyUnavailableError,
  parseActiveCommercialPolicy,
  RefundExecutionDecision,
  decideRefundExecution,
  RefundGateRequest,
} from '@aramo/commerce-contracts';

import type { PrismaService } from '../prisma/prisma.service.js';

type PolicyReader = Pick<PrismaService, 'commercialPolicyVersion'>;

/**
 * The dual gate against the database (the caller's transaction, or the root client): the current
 * ACTIVE version and the request's snapshotted version, each through the fail-closed parser with its
 * checksum re-verified (and the snapshot's checksum equal to the one the request pinned, NC-5).
 * Reads only; never a provider call.
 */
export async function evaluateRefundExecution(
  client: PolicyReader,
  req: RefundGateRequest,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<RefundExecutionDecision> {
  const active = await readParsed(async () => parseActiveCommercialPolicy(await client.commercialPolicyVersion.findFirst({ where: { status: 'ACTIVE' } })));
  const snapshot = await readParsed(async () => {
    const row = await client.commercialPolicyVersion.findUnique({ where: { id: req.policy_version_id } });
    if (row === null || row.status === 'DRAFT') throw new CommercialPolicyUnavailableError('MISSING');
    const p = parseActiveCommercialPolicy({ ...row, status: 'ACTIVE' });
    if (p.checksum !== req.policy_checksum) throw new CommercialPolicyUnavailableError('CHECKSUM_MISMATCH');
    return p;
  });
  const payload_ref = ((req.payload ?? {}) as Record<string, unknown>)['refund_policy_ref'];
  return decideRefundExecution({ switch_on: refundExecutionEnabled(env), active, snapshot, payload_ref });
}

async function readParsed(read: () => Promise<{ content: CommercialPolicyContent }>): Promise<CommercialPolicyContent | null> {
  try {
    return (await read()).content;
  } catch (e) {
    if (e instanceof CommercialPolicyUnavailableError) return null;
    throw e;
  }
}

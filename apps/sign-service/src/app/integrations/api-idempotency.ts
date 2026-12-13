import { Injectable } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { IdempotencyKeyReuseError, IdempotencyRequestInProgressError, SignIdempotencyRepository, idempotencyRequestHash } from '@aramo/sign';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-3 — every POST under /v1/sign/api accepts
// an Idempotency-Key header. A repeat within 24 hours with the same key and the same request
// returns the first response; the same key with a different request is refused (409
// idempotency_key_reused); a repeat while the first is still running is refused (409
// idempotency_request_in_progress). Keys are scoped to the installation, the acting principal
// and the operation. A failed first attempt releases the key, so the client may retry.
// (Stored in sign.SignIdempotencyKey, the Sign request-idempotency table, 24-hour TTL.)

const KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;

@Injectable()
export class SignApiIdempotency {
  constructor(private readonly repo: SignIdempotencyRepository) {}

  async run<T>(
    input: { key: string | undefined; tenant_id: string; actor_id: string; installation_id: string; operation: string; request: unknown; requestId: string; status: number },
    fn: () => Promise<T>,
  ): Promise<T> {
    if (input.key === undefined || input.key === '') return fn();
    if (!KEY_RE.test(input.key)) {
      throw new AramoError('VALIDATION_ERROR', 'Idempotency-Key must be 8-128 of A-Z a-z 0-9 _ -', 400, { requestId: input.requestId, details: { reason: 'invalid_idempotency_key' } });
    }
    let begun;
    try {
      begun = await this.repo.begin(
        { tenant_id: input.tenant_id, actor_id: input.actor_id, operation: `api:${input.installation_id}:${input.operation}`, key: input.key },
        idempotencyRequestHash(input.request),
      );
    } catch (e) {
      if (e instanceof IdempotencyKeyReuseError) {
        throw new AramoError('IDEMPOTENCY_KEY_CONFLICT', 'This Idempotency-Key was used for a different request', 409, { requestId: input.requestId, details: { reason: 'idempotency_key_reused' } });
      }
      if (e instanceof IdempotencyRequestInProgressError) {
        throw new AramoError('IDEMPOTENCY_KEY_CONFLICT', 'A request with this Idempotency-Key is still running', 409, { requestId: input.requestId, details: { reason: 'idempotency_request_in_progress' } });
      }
      throw e;
    }
    if (begun.kind === 'replay') return begun.body as T;
    try {
      const out = await fn();
      await this.repo.complete(begun.id, input.status, out);
      return out;
    } catch (e) {
      await this.repo.release(begun.id).catch(() => undefined);
      throw e;
    }
  }
}

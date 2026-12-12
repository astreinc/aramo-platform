// SIGN-CORRECT-1 A2 D-3 (UAT 2026-12-12, app = web) — a Sign admin / owner ends a correction pause
// through the same route as Sign web: POST …/correction/end, returning the envelope.
import { ApiError } from '../../../api/errors';
import type { WorkspaceClient } from '../../../api/workspaceClient';
import { endCorrection } from '../correctApi';

function client(impl: () => Promise<unknown>) {
  const callWithMeta = jest.fn(impl);
  return { ws: { callWithMeta } as unknown as WorkspaceClient, callWithMeta };
}

describe('endCorrection', () => {
  it('posts …/correction/end and returns the envelope with its ETag', async () => {
    const ok = client(async () => ({ data: { id: 'e1', correction: null }, etag: '"7"' }));
    const r = await endCorrection(ok.ws, 'e1');
    expect(ok.callWithMeta).toHaveBeenCalledWith('/v1/sign/sender/envelopes/{id}/correction/end', 'post', { path: { id: 'e1' } });
    expect(r).toEqual({ kind: 'ended', value: { detail: { id: 'e1', correction: null }, etag: '"7"' } });
  });

  it('a refusal (no manage_all) is shown, never thrown', async () => {
    const refused = client(async () =>
      Promise.reject(new ApiError({ status: 403, code: 'INSUFFICIENT_PERMISSIONS', reason: 'manage_all_required' })),
    );
    const r = await endCorrection(refused.ws, 'e1');
    expect(r.kind).toBe('refused');
    if (r.kind === 'refused') expect(r.message.length).toBeGreaterThan(0);
  });
});

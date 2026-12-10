// LIST-STATUS-1 L-6a (UAT PR #1203) — the app's envelope page reads its status and the SIGN-CORRECT-1
// A2 notice from the shared envelopeStatusDisplay, with the app's own envelope detail type.
import { envelopeStatusDisplay } from '@aramo/sign-client';

import type { SenderEnvelopeDetail } from '../../../features/inbox/types';

const time = () => '1:29 AM';
const detail = (over: Partial<SenderEnvelopeDetail>): SenderEnvelopeDetail =>
  ({ status: 'IN_PROGRESS', correction: null, ...over }) as SenderEnvelopeDetail;

describe('the envelope page status (app)', () => {
  it('a second sender sees Correcting and who / until when', () => {
    const d = envelopeStatusDisplay(detail({ correction: { paused_by_name: 'Deepika', until: '2026-12-11T01:29:00Z' } as SenderEnvelopeDetail['correction'] }), time);
    expect(d.status).toBe('CORRECTING');
    expect(d.correctionNotice).toBe('Correcting · by Deepika · signing paused until 1:29 AM');
  });

  it('no pause: the envelope’s own status and no notice', () => {
    expect(envelopeStatusDisplay(detail({}), time)).toEqual({ status: 'IN_PROGRESS', label: 'In progress', correctionNotice: null });
  });
});

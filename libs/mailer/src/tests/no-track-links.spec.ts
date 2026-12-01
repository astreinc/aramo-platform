import { describe, expect, it, vi } from 'vitest';

import { SesMailerAdapter } from '../lib/ses-mailer.adapter.js';
import { withNoTrackLinks } from '../lib/no-track-links.js';

// EMAIL-NO-TRACK-1 (LOCKED f2d0a38a) — every link of every email opts out of SES click
// tracking (`ses:no-track`), so a credential link never passes through an awstrack.me redirect.

describe('withNoTrackLinks', () => {
  it('adds the opt-out to every anchor, keeping its attributes and text', () => {
    const html = '<p>Hi</p><a href="https://sign.aramo.ai/s/tok">Review &amp; sign</a> or <a class="b" href=\'https://x.test/d/t\'>copy</a>';
    expect(withNoTrackLinks(html)).toBe('<p>Hi</p><a ses:no-track href="https://sign.aramo.ai/s/tok">Review &amp; sign</a> or <a ses:no-track class="b" href=\'https://x.test/d/t\'>copy</a>');
  });

  it('is case-insensitive, idempotent and never duplicates an existing opt-out', () => {
    const once = withNoTrackLinks('<A HREF="https://x.test">x</A><a ses:no-track href="https://y.test">y</a><a SES:NO-TRACK href="https://z.test">z</a>');
    expect(once).toBe('<a ses:no-track HREF="https://x.test">x</A><a ses:no-track href="https://y.test">y</a><a SES:NO-TRACK href="https://z.test">z</a>');
    expect(withNoTrackLinks(once)).toBe(once);
  });

  it('a quoted attribute may contain ">"; other tags starting with "a" are untouched', () => {
    const html = '<a title="a > b" href="https://x.test">x</a><abbr title="t">T</abbr><area href="https://m.test"><address>A</address><article></article><aside></aside><audio></audio>';
    expect(withNoTrackLinks(html)).toBe('<a ses:no-track title="a > b" href="https://x.test">x</a><abbr title="t">T</abbr><area href="https://m.test"><address>A</address><article></article><aside></aside><audio></audio>');
  });

  it('a bare <a> and text without anchors', () => {
    expect(withNoTrackLinks('<a>x</a>')).toBe('<a ses:no-track>x</a>');
    expect(withNoTrackLinks('plain text, no links: https://sign.aramo.ai/s/tok')).toBe('plain text, no links: https://sign.aramo.ai/s/tok');
  });
});

describe('SesMailerAdapter — the one send site applies it', () => {
  it('the SendEmailCommand HTML carries the opt-out on every anchor; the text part is unchanged', async () => {
    const send = vi.fn(async () => ({ MessageId: 'm1' }));
    const factory = { getConfig: () => ({ fromAddress: 'Aramo <support@aramo.ai>', region: 'us-east-1' }), getClient: () => ({ send }) };
    const adapter = new SesMailerAdapter(factory as never, { log: vi.fn() } as never);
    await adapter.send({ to: 'jane@x.test', subject: 'Please sign', html: '<a href="https://sign.aramo.ai/s/tok">Review</a><a href="https://sign.aramo.ai/report">Report</a>', text: 'Review: https://sign.aramo.ai/s/tok' });
    const input = (send.mock.calls[0] as unknown as [{ input: { Content: { Simple: { Body: { Html: { Data: string }; Text: { Data: string } } } } } }])[0].input;
    const html = input.Content.Simple.Body.Html.Data;
    expect(html.match(/<a /g)).toHaveLength(2);
    expect(html.match(/<a ses:no-track /g)).toHaveLength(2);
    expect(input.Content.Simple.Body.Text.Data).toBe('Review: https://sign.aramo.ai/s/tok');
  });
});

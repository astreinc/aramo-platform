// EMAIL-NO-TRACK-1 (LOCKED f2d0a38a) — Aramo email is never click-tracked.
//
// AWS SES rewrites every <a href> of an HTML email into an `awstrack.me` click-tracking
// redirect whenever engagement tracking is on (account-level VDM engagement metrics, or a
// configuration set's tracking options). Our links are often bearer credentials (signing
// /s/<token>, signed copy /d/<token>, sign-in and invite links), so they must never pass
// through a tracking redirect. SES honours a per-link opt-out attribute, `ses:no-track`
// (stripped before delivery). The ONE send site (SesMailerAdapter.send) applies this to
// every email, so every template — present and future — is covered without edits.
//
// Every `<a …>` start tag gets the attribute unless it already carries it. Attribute values
// in quotes may contain `>`; tag name matching is case-insensitive and never touches other
// tags that start with "a" (<abbr>, <area>, <address>, <article>, <aside>, <audio>).
const ANCHOR_START = /<a(?=[\s>/])((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
const HAS_NO_TRACK = /(?:^|\s)ses:no-track(?=[\s=/>]|$)/i;

export function withNoTrackLinks(html: string): string {
  return html.replace(ANCHOR_START, (tag: string, attrs: string) => (HAS_NO_TRACK.test(attrs) ? tag : `<a ses:no-track${attrs}>`));
}

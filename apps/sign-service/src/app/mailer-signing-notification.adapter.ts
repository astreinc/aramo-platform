import { Inject, Injectable, Optional } from '@nestjs/common';
import { MAILER_PORT, type MailerPort } from '@aramo/mailer';
import { readableTextOn, type SigningNotification, type SigningNotificationPort, type SigningNotificationResult } from '@aramo/sign';
import { signatureRequestSubject, subjectDocumentTitle } from '@aramo/sign-client';

import { SignBrandingService, emailLogoUrl, type EffectiveBranding } from './branding/sign-branding.service.js';

// DOC-3 §298 / Aramo Sign launch — binds the E-Sign SigningNotificationPort to the
// generic MailerPort (SES / stub by env). E-Sign imports no provider SDK.
//
// Content is rendered here per notification kind and audience. Every dynamic value
// is HTML-escaped; links are emitted only for http(s) URLs. Links carrying a raw
// token (signing_url, download_url) go into the body but are NEVER logged.
// `delivered` reflects what the mailer actually did: a provider failure throws,
// and the caller records it as FAILED.

const BRAND = 'Aramo Sign';

function esc(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function safeUrl(u: string | undefined): string | null {
  if (u === undefined) return null;
  return /^https?:\/\//i.test(u) ? u : null;
}

export interface Rendered {
  subject: string;
  lines: string[];
  action?: { label: string; url: string };
  footnote?: string;
  // Personal Free v1.1 §6.4 / M-A7 §5.2 — "Report this email" (every sender).
  report?: { label: string; url: string };
}

// Personal Free v1.1 §6.4 — the report link carries the recipient's own signing
// token in the URL FRAGMENT (never sent in a request line or logged by a server):
//   <origin>/s/<token>  →  <origin>/report#token=<token>
export function reportUrlFromSigningUrl(signing_url: string | undefined): string | null {
  const u = safeUrl(signing_url);
  if (u === null) return null;
  const m = /^(https?:\/\/[^#?]+?)\/s\/([A-Za-z0-9_-]{16,256})$/i.exec(u);
  return m === null ? null : `${m[1]}/report#token=${m[2]}`;
}

const REPORTABLE = new Set(['SIGNATURE_REQUEST', 'SIGNATURE_REMINDER']);

export function renderSigningNotification(n: SigningNotification, opts: { report_url?: string | null } = {}): Rendered {
  const r = renderBase(n);
  if (REPORTABLE.has(n.kind) && typeof opts.report_url === 'string') return { ...r, report: { label: 'Report this email', url: opts.report_url } };
  return r;
}

function renderBase(n: SigningNotification): Rendered {
  // The one subject rule (@aramo/sign-client): the editors start a subject as "Please sign: …",
  // so every line names the document WITHOUT that prefix, and the request email's subject is the
  // sender's subject as written (the prefix added only when missing). It once doubled it.
  const doc = subjectDocumentTitle(n.envelope_subject);
  const sender = (n.audience ?? 'SIGNER') === 'SENDER';
  // M-A5 §2 — a copy recipient never signs: copy wording.
  const copy = !sender && n.recipient_role === 'COPY';
  switch (n.kind) {
    case 'RECIPIENT_COPY': {
      const url = safeUrl(n.copy_url);
      return {
        subject: `For your records: ${doc}`,
        lines: [
          `You've been sent a copy of "${doc}". You don't need to sign it.`,
          ...(n.sender_message ? [`Message from the sender: ${n.sender_message}`] : []),
          'You can view the documents that were sent for signature from the button below.',
        ],
        action: url ? { label: 'View documents', url } : undefined,
        footnote: url ? 'This link is personal to you and expires after 30 days.' : undefined,
      };
    }
    case 'SIGNATURE_REQUEST': {
      const url = safeUrl(n.signing_url);
      return {
        subject: signatureRequestSubject(n.envelope_subject),
        lines: [
          `You've been asked to review and sign "${doc}".`,
          // Sign Mobile M-A3 §3 — the sender's message, as plain text (escaped below).
          ...(n.sender_message ? [`Message from the sender: ${n.sender_message}`] : []),
          'No account is needed — open the document from the button below.',
        ],
        action: url ? { label: 'Review & sign', url } : undefined,
        footnote: 'This signing link is personal to you. Do not forward this email.',
      };
    }
    case 'SIGNATURE_REMINDER': {
      const url = safeUrl(n.signing_url);
      return {
        subject: `Reminder: please sign ${doc}`,
        lines: [`"${doc}" is still waiting for your signature.`],
        action: url ? { label: 'Review & sign', url } : undefined,
        footnote: 'Earlier signing links for this document no longer work — use this one.',
      };
    }
    case 'SIGNATURE_COMPLETED': {
      if (sender) {
        const url = safeUrl(n.console_url);
        return {
          subject: `Completed: ${doc}`,
          lines: [`Everyone has signed "${doc}".`, 'The signed document and its certificate of completion are ready in Aramo Sign.'],
          action: url ? { label: 'View in Aramo Sign', url } : undefined,
        };
      }
      const url = safeUrl(n.download_url);
      if (copy) {
        return {
          subject: `Completed: ${doc}`,
          lines: [`Everyone has signed "${doc}". You were sent a copy for your records.`, url ? 'Download the signed copy and its certificate of completion below.' : 'The sender has the signed copy.'],
          action: url ? { label: 'Download signed copy', url } : undefined,
          footnote: url ? 'This download link is personal to you and expires after 30 days.' : undefined,
        };
      }
      return {
        subject: `Completed: ${doc}`,
        lines: [`Everyone has signed "${doc}".`, url ? 'Download your signed copy and its certificate of completion below.' : 'The sender has the signed copy.'],
        action: url ? { label: 'Download signed copy', url } : undefined,
        footnote: url ? 'This download link is personal to you and expires after 30 days.' : undefined,
      };
    }
    case 'SIGNATURE_DECLINED': {
      if (sender) {
        const url = safeUrl(n.console_url);
        return {
          subject: `Declined: ${doc}`,
          lines: [`A signer declined to sign "${doc}".`, ...(n.reason ? [`Reason given — ${n.reason}`] : []), 'The envelope has ended; no one can sign it now.'],
          action: url ? { label: 'View in Aramo Sign', url } : undefined,
        };
      }
      return {
        subject: `No longer needed: ${doc}`,
        lines: [copy ? `A signer declined "${doc}", so it will not be completed.` : `Another signer declined "${doc}", so it can no longer be signed.`, "You don't need to do anything."],
      };
    }
    case 'SIGNATURE_VOIDED':
      return {
        subject: `Withdrawn: ${doc}`,
        lines: [
          copy ? `The sender withdrew "${doc}", which you were sent a copy of.` : `The sender withdrew the request to sign "${doc}".`,
          ...(n.reason ? [`Reason given — ${n.reason}`] : []),
          copy ? "You don't need to do anything." : "Your signing link no longer works. You don't need to do anything.",
        ],
      };
    // SIGN-CORRECT-1 — the sender corrected the recipients: this person is no longer on it.
    case 'RECIPIENT_REMOVED':
      return {
        subject: `No longer needed: ${doc}`,
        lines: [
          copy ? `The sender changed who receives "${doc}", and you're no longer on it.` : `The sender changed who signs "${doc}", and you no longer need to sign it.`,
          copy ? "You don't need to do anything." : "Your signing link no longer works. You don't need to do anything.",
        ],
      };
    case 'SIGNER_SIGNED': {
      const url = safeUrl(n.console_url);
      const who = n.signer_name ?? 'A signer';
      const progress = n.signed_count !== undefined && n.signer_count !== undefined ? ` (${n.signed_count} of ${n.signer_count})` : '';
      return {
        subject: `${who} signed ${doc}${progress}`,
        lines: [
          `${who} signed "${doc}"${progress}.`,
          n.next_signer_name ? `${n.next_signer_name} is next and has been sent the document.` : 'The others can still sign.',
        ],
        action: url ? { label: 'View in Aramo Sign', url } : undefined,
      };
    }
    case 'SIGNER_EMAIL_CODE': {
      // SIGN-FREE-PARITY-1 S3 — the code is in the body only: mailers log the subject.
      const minutes = n.code_ttl_minutes ?? 10;
      return {
        subject: `Your code to sign ${doc}`,
        lines: [
          `Your code to open "${doc}" is ${n.one_time_code ?? ''}.`,
          `Enter it on the signing page. It works for ${minutes} minutes.`,
          "If you didn't ask for this code, you can ignore this email.",
        ],
        footnote: 'Never share this code. Aramo Sign will never ask you for it.',
      };
    }
    case 'IDENTITY_VERIFICATION_FAILED': {
      // Feature-Parity §1.9 — sender only. No document data is ever included.
      const url = safeUrl(n.console_url);
      const who = n.signer_name ?? 'A recipient';
      return {
        subject: `Identity check not passed: ${doc}`,
        lines: [
          n.verification_failure === 'name_mismatch'
            ? `${who} could not open "${doc}": the name on the ID they used does not match the name you entered for them.`
            : `${who} could not open "${doc}": they used every identity-check attempt.`,
          'They can no longer sign this envelope. Check the recipient details, then void it and send it again.',
        ],
        action: url ? { label: 'View in Aramo Sign', url } : undefined,
      };
    }
    case 'FORM_EMAIL_CODE': {
      // FORMS-1 R-3 — the respondent's code (body only: mailers log the subject). `doc` is the
      // form's name.
      const minutes = n.code_ttl_minutes ?? 10;
      return {
        subject: `Your code for ${doc}`,
        lines: [
          `Your code to continue to "${doc}" is ${n.one_time_code ?? ''}.`,
          `Enter it on the form page. It works for ${minutes} minutes.`,
          "If you didn't ask for this code, you can ignore this email.",
        ],
        footnote: 'Never share this code. Aramo Sign will never ask you for it.',
      };
    }
    case 'FORM_PAUSED': {
      // FORMS-1 R-4 / R-5 / R-6 — the publisher only. `doc` is the form's name.
      const url = safeUrl(n.console_url);
      const why =
        n.form_pause_reason === 'template_changed'
          ? 'Its template has a newer version. Open the form and choose Update form to use it.'
          : n.form_pause_reason === 'allowance_exhausted'
            ? "Your plan has no envelopes left this month. Each response is one envelope. The form can take responses again when envelopes are available; then resume it."
            : 'The person who published it can no longer send from this account. Someone who can manage forms can resume it or close it.';
      return {
        subject: `Form paused: ${doc}`,
        lines: [`Your form "${doc}" stopped accepting responses.`, why],
        action: url ? { label: 'Open in Aramo Sign', url } : undefined,
      };
    }
    case 'SIGNATURE_EXPIRED': {
      if (sender) {
        const url = safeUrl(n.console_url);
        return {
          subject: `Expired: ${doc}`,
          lines: [`"${doc}" expired before everyone signed.`, 'You can send it again from Aramo Sign.'],
          action: url ? { label: 'View in Aramo Sign', url } : undefined,
        };
      }
      return {
        subject: `Expired: ${doc}`,
        lines: copy
          ? [`The signing window for "${doc}" has closed before everyone signed.`, "You don't need to do anything."]
          : [`The signing window for "${doc}" has closed.`, 'If you still need to sign, ask the sender to send it again.'],
      };
    }
  }
}

// Feature-Parity §1.10 — the sending organization's branding in the email: its logo above the
// greeting, its primary colour on the action button, and "<display name> via Aramo Sign" as
// the sign-off. Every value is validated at write (colours #RRGGBB, Latin-1 display name) and
// escaped here. Without branding the email is exactly the default Aramo Sign email.
export interface EmailBranding {
  display_name: string | null;
  primary_color: string | null;
  logo_url: string | null;
}

export function emailBrandingOf(b: EffectiveBranding | null, env: NodeJS.ProcessEnv = process.env): EmailBranding | null {
  if (b === null) return null;
  const logo_url = emailLogoUrl(b, env);
  if (b.display_name === null && b.primary_color === null && logo_url === null) return null;
  return { display_name: b.display_name, primary_color: b.primary_color, logo_url };
}

export function renderEmail(input: SigningNotification, r: Rendered, brand: EmailBranding | null = null): { html: string; text: string } {
  const signOff = brand?.display_name ? `${brand.display_name} via ${BRAND}` : BRAND;
  const logo = brand?.logo_url ? safeUrl(brand.logo_url) : null;
  const actionStyle =
    brand?.primary_color != null
      ? ` style="display:inline-block;padding:10px 18px;border-radius:6px;background:${esc(brand.primary_color)};color:${readableTextOn(brand.primary_color)};text-decoration:none;font-weight:600"`
      : '';
  const html = [
    logo !== null ? `<p><img src="${esc(logo)}" alt="${esc(brand?.display_name ?? '')}" style="max-height:48px;max-width:200px"></p>` : '',
    `<p>Hello ${esc(input.to_name)},</p>`,
    ...r.lines.map((l) => `<p>${esc(l)}</p>`),
    r.action ? `<p><a href="${esc(r.action.url)}"${actionStyle}>${esc(r.action.label)}</a></p>` : '',
    r.footnote ? `<p style="color:#5c6770;font-size:13px">${esc(r.footnote)}</p>` : '',
    r.report
      ? `<p style="color:#5c6770;font-size:13px">Not expecting this, or don’t know the sender? <a href="${esc(r.report.url)}">${esc(r.report.label)}</a></p>`
      : '',
    `<p style="color:#5c6770;font-size:13px">— ${esc(signOff)}</p>`,
  ].join('');
  const text = [
    `Hello ${input.to_name},`,
    ...r.lines,
    r.action ? `${r.action.label}: ${r.action.url}` : '',
    r.footnote ?? '',
    r.report ? `Not expecting this, or don’t know the sender? ${r.report.label}: ${r.report.url}` : '',
    `— ${signOff}`,
  ]
    .filter((l) => l.length > 0)
    .join('\n\n');
  return { html, text };
}

@Injectable()
export class MailerSigningNotificationAdapter implements SigningNotificationPort {
  constructor(
    @Inject(MAILER_PORT) private readonly mailer: MailerPort,
    // Feature-Parity §1.10 — absent, or branding not applied ⇒ the default Aramo Sign email.
    @Optional() private readonly branding?: SignBrandingService,
  ) {}

  // Never lets branding fail a delivery: any error reads as "no branding".
  private async brandingFor(input: SigningNotification): Promise<EmailBranding | null> {
    if (this.branding === undefined || input.tenant_id === undefined || !this.branding.available()) return null;
    try {
      return emailBrandingOf(await this.branding.effective(input.tenant_id));
    } catch {
      return null;
    }
  }

  // Amendment M-A7 §5.2 (R-11) — every signing request and reminder carries
  // "Report this email", for Business and Personal senders alike (as the Aramo
  // Acceptable Use Policy §8.1 states). Until M-A7 only a Personal sender's did.
  private reportUrl(input: SigningNotification): string | null {
    return REPORTABLE.has(input.kind) ? reportUrlFromSigningUrl(input.signing_url) : null;
  }

  async notify(input: SigningNotification): Promise<SigningNotificationResult> {
    const r = renderSigningNotification(input, { report_url: this.reportUrl(input) });
    const { html, text } = renderEmail(input, r, await this.brandingFor(input));
    const sent = await this.mailer.send({ to: input.to_email, subject: r.subject, html, text });
    return { delivered: true, provider_message_id: sent.message_id };
  }
}

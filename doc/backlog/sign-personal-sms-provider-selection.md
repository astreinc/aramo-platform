# Backlog: Aramo Sign — SMS (US verification codes first)

**Status:** OPEN, US only. The provider is chosen and the code is deployed but switched off. What's left is the carrier registration, the legal texts and the go-live steps below.

**Raised by:**
- `Aramo-Sign-Personal-Free-Launch-Directive-v1_1-LOCKED` §6.3;
- `Aramo-Sign-Personal-Free-Launch-Directive-v1_1-Amendment-A1-v1_0-LOCKED` §A1-2 and §A1-6.

**PO decisions:**
- **2026-11-28:** the provider is AWS End User Messaging, in us-east-1 only.
- **2026-12-10:** US numbers only for now; India is deferred. The first 10DLC campaign carries **verification codes only**. Signing texts come later, as a second campaign.
- **2026-12-10:** like DocuSign and Zoho, **every new account verifies a mobile number at signup**, Personal and Business: PHONE-AT-SIGNUP-1 (LOCKED `31706c5d`).

## Why SMS

A young Personal account whose send trips `young_account_first_send_several_recipients` or `young_account_pdf_links` should verify its phone with a texted code.

Until SMS reaches the sender's number, PERSONAL-NO-SMS-1 (LOCKED `98c4fd8c`, deployed 2026-12-04) waives that step. Instead, the account gets young-account limits: 3 documents a day and 3 signers per envelope. The finding is recorded as evidence with `waived: 'no_sms'`. Once SMS can reach a number, the phone step returns for that number automatically (NS-6).

## Delivered (on main, deployed, switched off)

| What | Where | Switch |
|---|---|---|
| SMS sending through AWS End User Messaging (US, 10DLC) and MSG91 (India, DLT) | `apps/sign-service/src/app/messaging/messaging-adapters.ts` | `SIGN_SMS_PROVIDER` (unset = no SMS) |
| Personal sender phone step: "Verify your phone to send", "Text me a code" | `apps/sign-service/src/app/personal/sender-phone-step-up.service.ts`, `libs/sign-client/src/lib/phone-step-up.ts` | `SIGN_SENDER_PHONE_STEP_UP` (off) |
| STOP and START replies from AWS two-way SMS update the opt-out list | `apps/sign-service/src/app/messaging/aws-sns-inbound.ts`, `sign-messaging.service.ts` | `SIGN_SMS_AWS_INBOUND_TOPIC_ARN` |
| SMS consent (SMS-CONSENT-1 + A1): the user's own opt-in in Settings, the organization's certification, the evidence label, erasure | `libs/sign-client/src/lib/sms-consent.ts` and sign-service | Follows the switches above |
| Signer texts: invitations, reminders and signing codes | `apps/sign-service/src/app/messaging/` | `sign.sms_delivery` and `sign.sms_otp`, hard-coded `NOT_AVAILABLE` in `libs/subscription/src/lib/feature-availability.ts` |
| No-SMS fallback for young Personal accounts | PERSONAL-NO-SMS-1 | Always on |
| Mobile number verified at signup (Personal web + app, Business owner on web), recorded on the person's user; a number SMS can't reach is recorded unverified, never review | PHONE-AT-SIGNUP-1: `libs/identity/src/lib/personal/signup-phone.ts`, `apps/platform-admin/src/app/signup/` | `SIGN_SIGNUP_PHONE_VERIFY` (off) |
| One sender: signup codes go through sign-service (`/v1/sign/s2s/signup-sms`, internal) | `apps/sign-service/src/app/messaging/signup-sms.controller.ts` | `SIGN_SIGNUP_SMS_SECRET` (both containers) |
| US-only AWS sending (a Canadian or Caribbean +1 is not US) | `SIGN_SMS_AWS_COUNTRIES`, default `US` | Always on |

## AWS registration (read-only check, 2026-12-10)

| Item | State |
|---|---|
| 10DLC brand `registration-59bdaeedc9d846b5be9114938629d655` | COMPLETE (approved) |
| 10DLC campaign `registration-3309fcfe2ed54a81a10f70447827ff70` | CREATED, a draft. Still MIXED: not yet edited to codes only, not linked to the brand, not submitted. |
| Account tier | SANDBOX |
| Monthly SMS spend limit | $1 |
| Phone numbers | none |

The codes-only field values are drafted for approval in `Aramo/documents/Aramo-Sign-SMS-10DLC-Campaign-Codes-Only-Field-Values-20261210.md`.

## Pending: phase 1, US verification codes

In order. Steps 1 and 3 can start at the same time.

1. **Legal texts live** (PO + counsel). Approve the SMS sections of `Aramo/documents/Aramo-Sign-SMS-Legal-Drafts-SMS-CONSENT-1-20261128.md`, trimmed to verification codes:
   - AWS named as the SMS provider;
   - the line that mobile numbers and SMS consent are never shared with third parties for marketing.

   Then publish them:
   - the subprocessor list stops saying "SMS provider: Not yet selected" (`apps/sign-web/src/workspace/legal/catalog.ts:190`, `:221`);
   - the Privacy Notice gets a new version, which users accept again.

   **Blocks step 2:** carrier reviewers open these pages.
2. **Campaign** (PO, or the executor with PO OK).
   - Approve the codes-only field values, including decisions D-1 to D-3 in that document.
   - Attach screenshots of the opt-in screen (web and app).
   - Edit the draft, link it to the brand, and submit.
   - Carrier review follows.
3. **AWS Support case** (PO): production access (leave the sandbox) and a realistic monthly spend limit.
4. **US-only send rule:** built in PHONE-AT-SIGNUP-1 Part B (code). Still to do at go-live: an AWS protect configuration that allows only the US.
5. **After the campaign is approved** (PO, or the executor with PO OK):
   - a 10DLC number linked to the campaign;
   - HELP and STOP keyword replies set on the number (the code records STOP but does not send these replies);
   - the inbound reply topic subscribed to `POST /v1/sign/messaging/sms/inbound/aws`;
   - a send-only access key;
   - a monthly spend alarm.
6. **Box settings** (executor, with PO deploy authorization; snapshot the `.env` first):
   - `SIGN_SMS_PROVIDER=aws`;
   - `SIGN_SMS_AWS_ORIGINATION_IDENTITY`, `SIGN_SMS_AWS_REGION=us-east-1`;
   - `SIGN_SMS_AWS_ACCESS_KEY_ID` and `SIGN_SMS_AWS_SECRET_ACCESS_KEY`;
   - `SIGN_SMS_AWS_INBOUND_TOPIC_ARN`, and optionally `SIGN_SMS_AWS_CONFIGURATION_SET`;
   - `SIGN_SIGNUP_SMS_SECRET`, the same value for platform-admin and sign-service.

   Then recreate sign-service. No secret goes in Git.
7. **Test, then switch on** (PO authorization).
   - Test on a real phone: the code arrives, and STOP is recorded.
   - Then set `SIGN_SIGNUP_PHONE_VERIFY=1` (signup) and `SIGN_SENDER_PHONE_STEP_UP=1` (before sending). US numbers are verified; other numbers are recorded unverified and keep the PERSONAL-NO-SMS-1 limits.

## Pending: phase 2, signing texts (later)

**Who pays (PO 2026-12-10):**
- **Account phone verification** (once per account, at signup) is paid by Aramo.
- **Texts to signers** (invitations, reminders, signing codes) are paid by the organization with **SMS credits bought from Aramo**. The organization does not bring its own SMS provider: each one would need its own US 10DLC registration.

Credits plan:
- **One place to sell.** Credits are a billing product in the CCP console (the one place for plans, prices and billing products), never hand-made in Stripe.
- **Counted per text.** Each signer text uses the existing metered units `sign.sms_message` and `sign.sms_otp` (`libs/subscription/src/lib/usage/metered-units.ts`).
- **Managed by the organization** in Settings: the owner sees the balance, buys more, and gets a low-balance alert.
- **At zero credits,** signer texts stop. The email goes out as usual, and the sender sees a clear message. Signing is never blocked.
- **Recon question:** do carriers require each organization to be registered under Aramo's account for texts Aramo sends on its behalf, or does Aramo's own brand cover e-signature notifications? Settle this before the second campaign.

The rest of phase 2:
- **A second 10DLC campaign** on the same brand for:
  - signer invitations and reminders (with links);
  - signing codes sent to signers;
  - the Settings consent (path b);
  - organization certification (path c).
- **Switch on** `sign.sms_delivery` and `sign.sms_otp`. Both are a code change plus a PO commercial decision.
- **Wording.** The legal texts and the campaign need to cover signing texts. The sample texts are already in the code: `messaging-adapters.ts:55-57` and `libs/sign-client/src/lib/sms-consent.ts:26`.

## Deferred

- **India** (MSG91 + DLT: entity registration, the 6-letter sender name, templates). This likely needs the Indian company first. The MSG91 adapter is already built (`SIGN_SMS_MSG91_*`).

## Acceptance (phase 1)

- Legal texts approved and live: the subprocessor list and Privacy Notice name AWS, with a new version that users accept again.
- The codes-only campaign is approved, and the account is out of the sandbox with a set spend limit.
- PHONE-AT-SIGNUP-1 is merged and deployed (migration first).
- A 10DLC number with HELP and STOP replies, the inbound topic and the send-only key are set up.
- A real-phone test passes, and the PO authorizes `SIGN_SIGNUP_PHONE_VERIFY=1` and `SIGN_SENDER_PHONE_STEP_UP=1` in production.
- Not covered yet (PHONE-AT-SIGNUP-1 A7): invited members, operator-provisioned accounts and existing accounts are not asked for a number.

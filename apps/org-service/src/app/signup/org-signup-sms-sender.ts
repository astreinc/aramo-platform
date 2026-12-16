import { Logger } from '@nestjs/common';
import {
  awsSmsClient,
  awsSmsServes,
  maskPhone,
  sendAwsSms,
  signupPhoneVerifyEnabled,
  smsAwsCountries,
  verificationCodeSmsText,
  type AwsSmsSendClient,
  type AwsSmsSenderConfig,
  type SignupSmsOutcome,
  type SignupSmsSender,
} from '@aramo/identity-contracts';

// SIGNUP-SMS-ORG-1 (LOCKED c7ec0497) R-1 / S2 — org-service texts the signup verification code itself,
// through AWS End User Messaging SMS with its OWN AWS principal (the container's AWS_ACCESS_KEY_ID /
// AWS_SECRET_ACCESS_KEY are org-service's key pair, Org Phase 3 A2-4; IAM: D-2 (a)). It no longer goes
// through sign-service (R-5). Both senders use the one registered Aramo origination identity (R-3).
//
//   ORG_SMS_AWS_ORIGINATION_IDENTITY  the 10DLC number / pool id or ARN (required to send)
//   ORG_SMS_AWS_REGION                else AWS_REGION
//   ORG_SMS_AWS_CONFIGURATION_SET     optional
//   SIGN_SMS_AWS_COUNTRIES            the shared country rule (name kept; D-1 / D-4): default US, never +91
//
// Opt-out (D-1 (a)): the AWS account opt-out list. AWS refuses a STOP'd number and the refusal maps to
// opted_out; org-service never reads Sign's list.
//
// Fail closed (R-6 / AC-4): with the switch on and the sender NOT configured, reachable() throws (the
// caller answers "try again" and creates no account) and sendCode() answers 'failed' — never
// 'unreachable', which would let signup skip the step (A5). A number whose country this sender does not
// serve IS unreachable (A5: recorded unverified, signup goes on), as before.
//
// Logs carry the masked number only; the code is never logged.

export const ORG_SMS_ORIGINATION_ENV = 'ORG_SMS_AWS_ORIGINATION_IDENTITY';
export const ORG_SMS_REGION_ENV = 'ORG_SMS_AWS_REGION';
export const ORG_SMS_CONFIGURATION_SET_ENV = 'ORG_SMS_AWS_CONFIGURATION_SET';

export interface OrgSmsConfig extends AwsSmsSenderConfig {
  countries: readonly string[];
}

/** The sender's settings, or null when the origination identity or a region is unset. */
export function orgSmsConfigFromEnv(env: NodeJS.ProcessEnv = process.env): OrgSmsConfig | null {
  const origination = env[ORG_SMS_ORIGINATION_ENV]?.trim();
  const region = (env[ORG_SMS_REGION_ENV] ?? env['AWS_REGION'])?.trim();
  if (!origination || !region) return null;
  const set = env[ORG_SMS_CONFIGURATION_SET_ENV]?.trim();
  return { region, origination_identity: origination, countries: smsAwsCountries(env), ...(set ? { configuration_set: set } : {}) };
}

const NOT_CONFIGURED = `${ORG_SMS_ORIGINATION_ENV} / a region (${ORG_SMS_REGION_ENV} or AWS_REGION) are not set`;

export class OrgSignupSmsSender implements SignupSmsSender {
  private readonly log = new Logger('SignupSms');
  private readonly client: AwsSmsSendClient | null;

  constructor(
    private readonly config: OrgSmsConfig | null,
    client?: AwsSmsSendClient,
  ) {
    this.client = config === null ? null : (client ?? awsSmsClient(config));
  }

  async reachable(to_e164: string): Promise<boolean> {
    if (this.config === null) throw new Error(`signup SMS not configured: ${NOT_CONFIGURED}`);
    return awsSmsServes(to_e164, this.config.countries);
  }

  async sendCode(input: { to_e164: string; code: string; ttl_minutes: number; reference: string }): Promise<SignupSmsOutcome> {
    if (this.config === null || this.client === null) {
      this.log.warn(`signup code not sent to ${maskPhone(input.to_e164)}: ${NOT_CONFIGURED}`);
      return 'failed';
    }
    if (!awsSmsServes(input.to_e164, this.config.countries)) return 'unreachable';
    const r = await sendAwsSms(this.client, this.config, {
      to_e164: input.to_e164,
      body: verificationCodeSmsText(input.code, input.ttl_minutes),
      reference: input.reference,
    });
    if (r.outcome === 'sent') return 'sent';
    if (r.outcome === 'opted_out') return 'opted_out';
    this.log.warn(`signup code not sent to ${maskPhone(input.to_e164)} (aws: ${r.error_code})`);
    return 'failed';
  }
}

/**
 * The SIGNUP_SMS_SENDER binding: org-service's own AWS sender while the switch is on (A8), else null
 * (signup behaves exactly as before). A switch without the sender settings is logged at start-up; every
 * phone check then fails closed ("try again"), never skipping the step.
 */
export function signupSmsSenderFromEnv(env: NodeJS.ProcessEnv = process.env): SignupSmsSender | null {
  if (!signupPhoneVerifyEnabled(env)) return null;
  const config = orgSmsConfigFromEnv(env);
  if (config === null) {
    new Logger('SignupSms').error(`SIGN_SIGNUP_PHONE_VERIFY=1 but ${NOT_CONFIGURED}: signup phone checks will fail until they are`);
  } else {
    new Logger('SignupSms').log(`signup SMS sends to: ${config.countries.join(', ')}`);
  }
  return new OrgSignupSmsSender(config);
}

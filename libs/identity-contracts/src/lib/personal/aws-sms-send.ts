import { PinpointSMSVoiceV2Client, SendTextMessageCommand } from '@aws-sdk/client-pinpoint-sms-voice-v2';

// SIGNUP-SMS-ORG-1 (LOCKED c7ec0497) R-3 / R-4 — the ONE AWS End User Messaging SMS send, shared by the two
// permitted senders of the one registered Aramo origination identity: org-service (signup codes) and
// sign-service (Sign's own texts). Each service builds its own client with its OWN AWS principal; this
// helper only builds the SendTextMessageCommand and maps the result. Nothing here logs; the message body
// (which may carry a code) is never part of a result or an error code.

export interface AwsSmsSenderConfig {
  region: string;
  /** The registered 10DLC origination identity (phone number / pool id or ARN). */
  origination_identity: string;
  configuration_set?: string;
  /** The service's own key pair; unset = the SDK default credential chain. */
  credentials?: { accessKeyId: string; secretAccessKey: string };
}

export interface AwsSmsSendClient {
  send(command: SendTextMessageCommand): Promise<{ MessageId?: string }>;
}

export type AwsSmsSendResult =
  | { outcome: 'sent'; message_id: string | null }
  /** AWS refused: the number is on the account's opt-out list (a STOP reply). */
  | { outcome: 'opted_out' }
  | { outcome: 'failed'; error_code: string };

/** AWS's refusal reason for a number on the account opt-out list. */
export const AWS_SMS_OPTED_OUT_REASON = 'DESTINATION_PHONE_NUMBER_OPTED_OUT';

export function awsSmsClient(config: AwsSmsSenderConfig): AwsSmsSendClient {
  return new PinpointSMSVoiceV2Client({ region: config.region, ...(config.credentials ? { credentials: config.credentials } : {}) });
}

/** Text one TRANSACTIONAL message from the origination identity. Never throws. */
export async function sendAwsSms(
  client: AwsSmsSendClient,
  config: AwsSmsSenderConfig,
  message: { to_e164: string; body: string; reference: string },
): Promise<AwsSmsSendResult> {
  try {
    const out = await client.send(
      new SendTextMessageCommand({
        DestinationPhoneNumber: message.to_e164,
        OriginationIdentity: config.origination_identity,
        MessageBody: message.body,
        MessageType: 'TRANSACTIONAL',
        ...(config.configuration_set ? { ConfigurationSetName: config.configuration_set } : {}),
        Context: { aramo_ref: message.reference },
      }),
    );
    return { outcome: 'sent', message_id: out.MessageId ?? null };
  } catch (err) {
    const e = err as { name?: string; Reason?: string };
    if (e.Reason === AWS_SMS_OPTED_OUT_REASON) return { outcome: 'opted_out' };
    return { outcome: 'failed', error_code: (e.Reason ?? e.name ?? 'send_failed').slice(0, 64) };
  }
}

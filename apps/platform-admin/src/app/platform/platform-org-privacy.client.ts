import { Logger, type Provider } from '@nestjs/common';
import { AramoError, ERROR_CODES } from '@aramo/common';
import { ORG_PRIVACY_REQUESTS, OrgPrivacyRequestsHttpClient, type OrgCommandRefusal, type OrgPrivacyRequests } from '@aramo/org-connections';

// D-7(b) D-8 + PO ruling H1 — platform-admin's binding of org-service's privacy-request contracts
// (caller platform, ORG_S2S_KEY_PLATFORM). Fails closed: org-service unreachable / unconfigured / a
// refused signature / a malformed answer → 503 ORG_SERVICE_UNAVAILABLE; a refusal the operator must see
// (400 / 403 / 404 / 409 with the error envelope) is re-raised unchanged (an unknown code fails closed).

type ErrorCode = ConstructorParameters<typeof AramoError>[0];
const KNOWN: ReadonlySet<string> = new Set<string>(ERROR_CODES);

export function platformOrgUnavailable(reason: string, requestId: string): AramoError {
  return new AramoError('ORG_SERVICE_UNAVAILABLE', 'The privacy request could not be reached. Try again in a moment.', 503, { requestId, details: { reason } });
}

export function platformOrgRefused(refusal: OrgCommandRefusal, requestId: string): AramoError {
  if (!KNOWN.has(refusal.code)) return platformOrgUnavailable('org_refusal_unknown_code', requestId);
  return new AramoError(refusal.code as ErrorCode, refusal.message, refusal.status, { requestId, details: refusal.details });
}

export const platformOrgPrivacyRequests: Provider = {
  provide: ORG_PRIVACY_REQUESTS,
  useFactory: (): OrgPrivacyRequests =>
    new OrgPrivacyRequestsHttpClient({
      caller: 'platform',
      unavailable: platformOrgUnavailable,
      refused: platformOrgRefused,
      onFailure: (what, reason) => new Logger('OrgPrivacyRequests').warn(`organization ${what} failed (fail closed): ${reason}`),
    }),
};

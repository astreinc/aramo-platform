export { AuthStorageModule } from './lib/auth-storage.module.js';
export { RefreshTokenService } from './lib/refresh-token.service.js';
export { RotationRaceError } from './lib/refresh-token.repository.js';
export type { RefreshTokenDto } from './lib/dto/refresh-token.dto.js';

// AUTH-SIGNIN-1 Amendment M-A1 — native device sessions + redeemed-code ledger.
export { NativeDeviceSessionService } from './lib/native-device-session.service.js';
export { NATIVE_PLATFORMS } from './lib/dto/native-device-session.dto.js';
export type { NativeDeviceSessionDto, NativePlatform, CodeRedemptionOutcome } from './lib/dto/native-device-session.dto.js';

// Auth-Decoupling PR-1 — host auth-profile registry surface.
export { HostAuthProfileStore } from './lib/host-auth-profile.store.js';
export { HOST_CLASSES } from './lib/dto/host-auth-profile.dto.js';
export type { HostAuthProfileDto, HostClass } from './lib/dto/host-auth-profile.dto.js';
export {
  SEED_POOL_ID,
  DEFAULT_PLATFORM_HOST,
  DEFAULT_PORTAL_HOST,
  DEFAULT_PRODUCT_HOST,
  buildHostAuthProfileSeedRows,
  seedHostAuthProfiles,
} from './lib/host-auth-profile.seed.js';
export type {
  HostAuthProfileSeedRow,
  HostAuthProfileSeedClient,
} from './lib/host-auth-profile.seed.js';
// AUTH-SIGNIN-1 Amendment A1 — the single-use central sign-in hand-back.
export { HandbackCodeService, HANDBACK_TTL_MS, sha256Hex } from './lib/handback-code.service.js';
export type { HandbackIssue, HandbackRedeemed } from './lib/handback-code.service.js';
// D-7(b) R-2 / R-5 (S4b part 2) — auth-service's sign-in link data (ExternalIdentity, ExternalIdentityIdp,
// PendingIdentityLink), moved from identity to auth_storage, and the link email-code rules.
export {
  SignInLinkRepository,
  PENDING_LINK_TTL_MS,
  PENDING_LINK_RETENTION_MS,
  EMAIL_PROVING_IDPS,
  hashLinkHandle,
  type PendingLinkReason,
  type PendingIdentityRow,
  type ConsumedPendingIdentity,
  type AttachPolicy,
  type AttachWriteOutcome,
  type RemoveMethodWriteOutcome,
} from './lib/sign-in-link.repository.js';
export {
  LINK_OTP_DIGITS,
  LINK_OTP_TTL_MS,
  LINK_OTP_MAX_ATTEMPTS,
  LINK_OTP_RESEND_GAP_MS,
  LINK_OTP_MAX_SENDS_PER_DAY,
  generateLinkOtp,
  hashLinkOtp,
  checkLinkOtp,
  mayResendLinkOtp,
  type LinkOtpState,
  type LinkOtpCheck,
} from './lib/link-otp.js';

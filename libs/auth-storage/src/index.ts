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

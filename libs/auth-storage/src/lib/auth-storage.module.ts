import { Module } from '@nestjs/common';
import { CommonModule } from '@aramo/common';

import { HostAuthProfileRepository } from './host-auth-profile.repository.js';
import { HostAuthProfileStore } from './host-auth-profile.store.js';
import { NativeDeviceSessionRepository } from './native-device-session.repository.js';
import { HandbackCodeService } from './handback-code.service.js';
import { NativeDeviceSessionService } from './native-device-session.service.js';
import { PrismaService } from './prisma/prisma.service.js';
import { RefreshTokenRepository } from './refresh-token.repository.js';
import { RefreshTokenService } from './refresh-token.service.js';
import { SignInLinkRepository } from './sign-in-link.repository.js';

// PR-8.0a-Reground §7. AuthStorageModule exports RefreshTokenService only;
// PrismaService and RefreshTokenRepository are internal implementation
// detail (consistent with libs/identity wiring: services are the public
// surface; repositories are not exported).
//
// Auth-Decoupling PR-1 — also exports HostAuthProfileStore (the host
// auth-profile registry read surface); HostAuthProfileRepository stays internal,
// same repo/service split.
@Module({
  imports: [CommonModule],
  providers: [
    PrismaService,
    RefreshTokenRepository,
    RefreshTokenService,
    HostAuthProfileRepository,
    HostAuthProfileStore,
    // AUTH-SIGNIN-1 Amendment M-A1 — native device sessions + redeemed-code ledger.
    NativeDeviceSessionRepository,
    NativeDeviceSessionService,
    // AUTH-SIGNIN-1 Amendment A1 — the single-use central sign-in hand-back.
    HandbackCodeService,
    // D-7(b) R-2 / R-5 (S4b part 2) — auth-service's sign-in link data (moved from identity).
    SignInLinkRepository,
  ],
  exports: [RefreshTokenService, HostAuthProfileStore, NativeDeviceSessionService, HandbackCodeService, SignInLinkRepository],
})
export class AuthStorageModule {}

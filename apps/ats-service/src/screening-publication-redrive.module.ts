import { Module } from '@nestjs/common';
import { CommerceCallerModule } from '@aramo/commerce-contracts';

import { RtrQualifiedTransitionGuardModule } from './rtr/rtr-qualified-transition-guard.module.js';
import { TechnicalScreeningApiModule } from './technical-screening/technical-screening-api.module.js';

// Talent Lifecycle R1–R5 Impl Directive v1.2 §4.5 — this process's module graph contains
// PipelineRepository (via MicrosoftModule), so the MANDATORY RTR guard is bound here too:
// no process that can run a Pipeline transition may lack it (an unbound guard refuses
// `qualified`). A process-local root keeps TechnicalScreeningApiModule itself unchanged.
// COMMERCE-OWNER-1 (LOCKED) S2 — the ATS commerce identity for any plan-access read on this path (caller `ats`).
@Module({ imports: [CommerceCallerModule.forRoot('ats'), TechnicalScreeningApiModule, RtrQualifiedTransitionGuardModule] })
export class ScreeningPublicationRedriveModule {}

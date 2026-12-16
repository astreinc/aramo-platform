import { Module } from '@nestjs/common';
import { CommerceCallerModule } from '@aramo/commerce-contracts';

import { AtsTalentEventsModule } from '../ats-talent-events/ats-talent-events.module.js';

import { TalentIntakePublisherModule } from './talent-intake-publisher.module.js';

// ADR-0033 / single-box — the dedicated Talent Intake WORKER context. It boots
// ONLY the lease-safe outbox drain and its publisher/handler/extraction closure
// (via TalentIntakePublisherModule) — NOT the full API/HTTP graph and NONE of the
// other API background workers — so a single-box worker container stays lean on
// the 4 GB box. Started by talent-intake-worker.main.ts as a NestFactory
// application context (no HTTP listener). With TALENT_INTAKE_TRANSPORT=singlebox
// the drain delivers each canonical outbox envelope directly to the in-process
// TalentIntakeMessageHandler; with eventbridge it publishes to the bus — same
// worker, same real DI graph, transport chosen by config.
//
// ATI-SEP-1 A3 — the worker also hosts the ATS talent outbox drain
// (AtsTalentEventsModule; ON by default here, see talent-intake-worker.main.ts),
// so the post-commit talent.* consumers never run in the API request process.
// COMMERCE-OWNER-1 (LOCKED) S2 / F-11 — the worker's commerce identity (caller `ats`, COMMERCE_S2S_KEY_ATS).
@Module({ imports: [CommerceCallerModule.forRoot('ats'), TalentIntakePublisherModule, AtsTalentEventsModule] })
export class TalentIntakeWorkerModule {}

import { Global, Module } from '@nestjs/common';
import { INTERVIEWER_VALIDATOR } from '@aramo/client-selection';

import { IdentityInterviewerValidator } from './interviewer-validator.adapter.js';

// Slice B (Calendar/Interview §9) — binds the lib's INTERVIEWER_VALIDATOR port to the
// IdentityService-backed adapter. @Global so the ClientSelectionController (declared in the
// client-selection lib module) can resolve the token without the lib importing identity.
// D-7(b) (LOCKED) R-7 / S6: the adapter reads the roster through org-service's contracts; no identity module is imported.
@Global()
@Module({
  providers: [
    IdentityInterviewerValidator,
    { provide: INTERVIEWER_VALIDATOR, useClass: IdentityInterviewerValidator },
  ],
  exports: [INTERVIEWER_VALIDATOR],
})
export class InterviewerValidatorModule {}

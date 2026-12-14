// DOCUMENTS⊥ATS NEGATIVE CONTROL — DO NOT IMPORT FROM PRODUCTION CODE.
//
// Aramo-Documents-Service-Directive-v1_0-LOCKED R-1 — a deliberate, committed breach of the
// documents wall: a scope:documents project (`documents-service`) importing a scope:ats lib
// (`talent-record`). It exists ONLY to PROVE that @nx/enforce-module-boundaries rejects such an
// import (the org, Sign and platform precedents).
//
// Isolation (so it never reds a real target):
//   - eslint.config.mjs `ignores` ('**/documents-negative-control/**') keeps it out of the real lint gate.
//   - apps/documents-service/tsconfig.app.json `exclude` keeps it out of the build.
//
// The wall-fires spec (../tests/documents-negative-control.spec.ts) lints THIS file with
// `eslint --no-ignore` and asserts the boundary rule fires. If this ever lints clean, the wall is
// broken.
import * as talentRecordAtsLib from '@aramo/talent-record';

export const DOCUMENTS_NEGATIVE_CONTROL_REFERENCE = talentRecordAtsLib;

// COMMERCE NEGATIVE CONTROL — DO NOT IMPORT FROM PRODUCTION CODE.
//
// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-1 / R-12 — a deliberate, committed breach of the commerce wall:
// a scope:commerce project (`commerce-service`) importing a scope:ats lib (`talent-record`) and a
// scope:boundary lib (`policy-engine`; not `sign`, whose own isolation guard lists every importer). It exists ONLY to PROVE that @nx/enforce-module-boundaries rejects
// such imports (the documents, org, Sign and platform precedents).
//
// Isolation (so it never reds a real target):
//   - eslint.config.mjs `ignores` ('**/commerce-negative-control/**') keeps it out of the real lint gate.
//   - apps/commerce-service/tsconfig.app.json `exclude` keeps it out of the build.
//
// The wall-fires spec (../tests/commerce-negative-control.spec.ts) lints THIS file with
// `eslint --no-ignore` and asserts the boundary rule fires on both imports. If this ever lints
// clean, the wall is broken.
import * as policyEngineBoundaryLib from '@aramo/policy-engine';
import * as talentRecordAtsLib from '@aramo/talent-record';

export const COMMERCE_NEGATIVE_CONTROL_REFERENCE = [talentRecordAtsLib, policyEngineBoundaryLib];

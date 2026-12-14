// ORG⊥ATS NEGATIVE CONTROL — DO NOT IMPORT FROM PRODUCTION CODE.
//
// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED D-a — a deliberate, committed breach
// of the organization wall: a scope:org project (`org-service`) importing a scope:ats lib
// (`selection`). It exists ONLY to PROVE that @nx/enforce-module-boundaries rejects such an import
// (the Sign and platform precedents).
//
// Isolation (so it never reds a real target):
//   - eslint.config.mjs `ignores` ('**/org-negative-control/**') keeps it out of the real lint gate.
//   - apps/org-service/tsconfig.app.json `exclude` keeps it out of the build.
//
// The wall-fires spec (../tests/org-negative-control.spec.ts) lints THIS file with
// `eslint --no-ignore` and asserts the boundary rule fires. If this ever lints clean, the wall is
// broken.
import * as selectionAtsLib from '@aramo/selection';

export const ORG_NEGATIVE_CONTROL_REFERENCE = selectionAtsLib;

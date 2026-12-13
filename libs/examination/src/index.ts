export { ExaminationModule } from './lib/examination.module.js';
export { ExaminationRepository } from './lib/examination.repository.js';
// T1-a — ports-and-adapters: examination declares the requisition-state port;
// apps/ats-service provides the adapter. See requisition-state-reader.port.ts.
export {
  REQUISITION_STATE_READER,
  type RequisitionStateReader,
} from './lib/requisition-state-reader.port.js';
export type {
  CreateExaminationSnapshotInput,
  TalentJobExaminationRow,
  MarkSupersededInput,
  // M3 PR-7 §4.1 — Live List query input.
  FindActiveReqLiveListInput,
  ExaminationTriggerValue,
  ExaminationTierValue,
  ExaminationLifecycleStateValue,
  // M4 PR-5 §4.3 / §4.5 — ExaminationOverride entity surface.
  OverrideTypeValue,
  CreateOverrideInput,
} from './lib/examination.repository.js';
export { CreateOverrideRequestDto } from './lib/dto/create-override-request.dto.js';
export type {
  ExaminationOverrideView,
  CreateOverrideResponseDto,
} from './lib/dto/create-override-request.dto.js';
export { PrismaService } from './lib/prisma/prisma.service.js';

// SKILL-TAX-1E — canonical SHADOW matching (dark/observe-only). Pure taxonomy +
// classifier and the append-only observation repository. NEVER on a response.
export {
  CANONICAL_MATCH_CLASSES,
  classifyCriticalSkill,
  computeSourceSetDivergence,
  computeShadowObservations,
} from './lib/canonical-match-shadow.taxonomy.js';
export type {
  CanonicalMatchClass,
  NormalizedTalentSkill,
  NormalizedCriticalRequirement,
  ShadowObservation,
} from './lib/canonical-match-shadow.taxonomy.js';
export { CanonicalMatchShadowRepository } from './lib/canonical-match-shadow.repository.js';
export type { PersistObservationsInput } from './lib/canonical-match-shadow.repository.js';

// M3 PR-6 — Reasoning + evidence linkage (TalentJobExaminationFull)
// typed projection. Project-only (§2 Ruling 2); read-only.
export {
  projectFullView,
  projectSummaryView,
} from './lib/examination-full.projection.js';
export type {
  // Fully-specified (Group 2 §2.4 byte-faithful)
  ExaminationReasoning,
  ExaminationReasoningCategory,
  EvidenceReference,
  EvidenceEntityTypeValue,
  RiskFlag,
  RiskFlagType,
  RiskFlagSeverity,
  ConfidenceIndicator,
  ConfidenceIndicators,
  ConfidenceLevel,
  DeltaToEntrustable,
  DeltaCurrentTier,
  DeltaNextTierTarget,
  // Named-only (PR-6-defined name-keyed projection shapes; Ruling 1)
  SkillMatchSummary,
  SkillMatchSummaryPerSkill,
  ExperienceMatchSummary,
  ConstraintCheckSummary,
  FreshnessIndicator,
  // Projected views (read boundary)
  TalentJobExaminationSummaryView,
  TalentJobExaminationFullView,
} from './lib/examination-full.types.js';

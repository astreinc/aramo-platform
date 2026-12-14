export { ActivityModule } from './lib/activity.module.js';
export { ActivityController } from './lib/activity.controller.js';
export { ActivityRepository } from './lib/activity.repository.js';
export { PrismaService as ActivityPrismaService } from './lib/prisma/prisma.service.js';

// PR-A5a — in-tx insert helper used by @aramo/pipeline (and any future
// caller). Mirrors @aramo/metering recordUsage shape: takes a prisma
// instance + input, returns an unawaited PrismaPromise the caller
// composes into its existing $transaction([...]) array.
export {
  insertActivityInTx,
  type InsertActivityInput,
} from './lib/insert-activity.js';

export {
  ACTIVITY_TYPE_VALUES,
  isActivityType,
  type ActivityType,
  type ActivityView,
  CreateActivityRequestDto,
  NOTE_CATEGORY_VALUES,
  DEFAULT_NOTE_CATEGORY,
  isNoteCategory,
  type NoteCategory,
  NOTE_VISIBILITY_VALUES,
  DEFAULT_NOTE_VISIBILITY,
  isNoteVisibility,
  type NoteVisibility,
  NOTE_BODY_FORMAT_VALUES,
  DEFAULT_NOTE_BODY_FORMAT,
  isNoteBodyFormat,
  type NoteBodyFormat,
  NOTE_EVENT_TYPE_VALUES,
  isNoteEventType,
  type NoteEventType,
} from './lib/dto/index.js';

// CONTACTS-1 §8 — contact-subject seam (bound by apps/ats-service over @aramo/contact).
export {
  ACTIVITY_CONTACT_SUBJECT,
  CONTACT_SUBJECT_TYPE,
  type ActivityContactSubjectPort,
} from './lib/contact-subject.port.js';

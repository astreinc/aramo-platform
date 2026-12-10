// The navigation map (handoff §2), typed. Route params never carry capability tokens:
// guest signing receives an opaque vault handle (links/guestTokenVault.ts).
import type { NavigatorScreenParams } from '@react-navigation/native';

import type { SendStep } from '../state/draftStore';

/**
 * Agreements status chips (M-A4 §3.1); 'done' is labelled "Completed" (all end statuses);
 * 'upcoming' (W2 A3.2) holds received items whose turn is later.
 */
export type AgreementsFilter = 'all' | 'needs_me' | 'upcoming' | 'waiting' | 'drafts' | 'done';
/** Last-activity window, applied on the device over the loaded rows (M-A4 §3.2). */
export type AgreementsRange = '30d' | '6m' | '12m' | 'all';
/** How the Send flow was opened from the + button (M-A4 §1.3). 'self' needs FEATURES.selfSign. */
export type SendFlowIntent = 'request' | 'self';
export type EnvelopeDetailTab = 'recipients' | 'documents' | 'activity';
/** Where the Plans screen was opened from (M-A12 W1-G.1). */
export type PlansEntry = 'home' | 'templates' | 'settings' | 'limit';

/**
 * The two root tabs (M-A4 §1.1). Search: the shared top bar's search pill on Home calls
 * features/shell/searchFocus.ts `requestSearchFocus()` and switches to Agreements, which
 * consumes the request on focus and focuses its search field.
 */
export type MainTabParamList = {
  Home: undefined;
  /**
   * LIST-MODEL-1 LM-4 — `query`: the shared list model's URL parameters (the same as Sign web,
   * e.g. "quick=action_required" or "view=drafts"); `filter` / `range` are the older names,
   * mapped by the shared rule.
   */
  Agreements: { query?: string; filter?: AgreementsFilter; range?: AgreementsRange } | undefined;
};

export type RootStackParamList = {
  /** Signed out. */
  SignIn: undefined;
  /** Signed out: native Personal signup (M-A11), Android only. */
  Signup: undefined;
  Unlock: undefined;
  /** Signed in: the two tabs (Home · Agreements). */
  Main: NavigatorScreenParams<MainTabParamList> | undefined;
  /** Side-menu stack screens with a "‹ Home" back link (M-A4 §1.5). */
  Notifications: undefined;
  /** `section: 'settings'` opens Account scrolled to its settings (side menu "Settings"). */
  Account: { section?: 'settings' } | undefined;
  /** Templates list (M-A4 §6.4); the side-menu item shows only while sign.templates is available. */
  Templates: undefined;
  /**
   * M-A12 W1-A — "Sign a document": the self-sign flow (no Recipients step). M-A14: opened
   * from the Add Documents sheet over Home; `start: 'templates'` opens the template picker.
   */
  SelfSign: { start?: 'templates' } | undefined;
  /** M-A12 W1-D — Tasks: Needs me + Upcoming, with filter and sort (Home "Assigned tasks"). */
  Tasks: undefined;
  /** M-A12 W1-G — Plans and in-app purchase; `from` sets the reason line and the way back. */
  Plans: { from?: PlansEntry } | undefined;
  /** M-A12 W1-E — the user's own Sign profile. */
  Profile: undefined;
  EnvelopeDetail: { envelopeId: string; initialTab?: EnvelopeDetailTab };
  /** SIGN-CORRECT-1 — correct a sent envelope's recipients (shown when actions.correct allows). */
  CorrectRecipients: { envelopeId: string };
  /**
   * Signing a claimed inbox envelope (consent -> fields -> signed). `envelopeId` is the
   * INBOX ITEM id (GET /v1/sign/inbox `id`): the inbox never exposes the sender's
   * envelope id (directive §4.6), and POST /v1/sign/inbox/{id}/sign takes the item id.
   */
  Signing: { envelopeId: string };
  /** A received (claimed) envelope: only what the inbox item returns (C-6, §4.6). */
  ReceivedEnvelope: { inboxItemId: string };
  /** Read-only pages: a sender document's source, or the executed copy / certificate. */
  DocumentViewer: {
    envelopeId: string;
    documentId?: string;
    kind?: 'source' | 'executed' | 'certificate';
  };
  /** New envelope or "Continue editing" a draft, at a step. */
  SendFlow:
    | { localDraftId?: string; envelopeId?: string; step?: SendStep; intent?: SendFlowIntent }
    | undefined;
  /**
   * Signing from an emailed /s/ or /d/ link; available signed in OR signed out.
   * `origin: 'self'` = "Sign a document" (M-A5 §4): the handle holds a SELF session
   * token (never claimable into the inbox, §5), and Done opens the sent envelope.
   */
  GuestSigning: {
    handle: string;
    mode: 'sign' | 'download';
    origin?: 'link' | 'self';
    envelopeId?: string;
  };
  /**
   * Locked hosted (in-person) signing (M-A5 §3.3). `handle` is an opaque vault handle
   * for the HOSTED session token (never the token); `expiresAt` is the session's end.
   */
  HostedSigning: { handle: string; signerName: string; envelopeId: string; expiresAt: string };
};

declare global {
  namespace ReactNavigation {
    // eslint-disable-next-line @typescript-eslint/no-empty-object-type
    interface RootParamList extends RootStackParamList {}
  }
}

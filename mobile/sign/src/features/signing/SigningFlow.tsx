// The signer experience (handoff §4.4; directive §6, §9, §10; M-A2 §2): consent →
// fields → signed, plus decline, adopt, text entry and the biometric confirmation.
// Runs ONLY on a GuestSigningSession (capability-token transport). Used by the emailed
// link flow (GuestSigningScreen) and by inbox signing (SigningScreen).
// M-A12 W1-C: "Page n of N" with up / down arrows; Find in document (the signer text
// layer on the same token transport, searched and highlighted on the device); the header
// overflow "…" (Find, Document details, Decline, Ask someone else to sign, Help); and the
// profile field types. Field-test batch 1 SIG-11 (+A1): on a signed-in session the server's
// `profile_prefill` pre-fills EMAIL (the recipient email) on open and OFFERS the profile values:
// the "Fill from my profile" banner and one field's hint fill only on the signer's tap. An offer
// not taken is never sent (not saved as you go, not at Finish).
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  findNodeHandle,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Path } from 'react-native-svg';

import type { GuestSigningSession } from '../../api/guestSigningClient';
import { useServices } from '../../app/ServicesContext';
import { biometricCapability, biometricConfirmPref, confirmLocally } from '../../auth/biometric';
import { Banner } from '../../components/Banner';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { WEB_LINKS } from '../../config/env';
import { FindBar, HighlightOverlay, PageNavigator } from '../find/FindBar';
import { pageInView } from '../find/findModel';
import { signerTextLayer } from '../find/textLayerApi';
import { useFind, type FindDoc } from '../find/useFind';
import * as WebBrowser from 'expo-web-browser';
import { Sheet } from '../../components/Sheet';
import { useToast } from '../../components/Toast';
import { useTheme } from '../../theme';
import { dateTime } from '../inbox/agreementsModel';
import { useOnline } from '../inbox/queries';
import { CheckRow, ProgressBar, ReasonSheet } from '../inbox/ui';
import { TextField } from '../send/ui';
import {
  loadSavedMarks,
  saveDefaultMark,
  SCRIPT_FONT,
  type AdoptTarget,
  type SavedMarks,
} from './adopt';
import { AdoptSignatureSheet, type AdoptResult } from './AdoptSignatureSheet';
import { FieldEditor } from './FieldEditor';
import { boxOnPage, PdfPages, pageSizesFromBase64, type PageLayout } from './PdfPages';
import {
  acceptAndLoad,
  ACCESS_CODE_COPY,
  accessCodeWrongText,
  classifySigningError,
  identityCheckStatus,
  IDENTITY_COPY,
  sendSignerCode,
  SIGNER_STEP_COPY,
  SMS_CODE_COPY,
  signerCodeStatus,
  startIdentityCheck,
  submitAccessCode,
  verifySignerCode,
  declineSigning,
  DELEGATE_COPY,
  SIGNING_REPORT_COPY,
  reportFromSigning,
  requestReuseValues,
  DELEGATE_REASON_MAX,
  delegateRefusalCopy,
  delegateSigning,
  delegatedCopy,
  fieldRefusalOf,
  incompleteCopy,
  validDelegate,
  loadSource,
  openSigning,
  SIGNING_COPY,
  saveAnswers,
  submitSigning,
  waitingForCopy,
  type Disclosure,
  type IdentityOutcome,
  type SignerCodeMethod,
  type SignerCodeState,
  type SignerView,
  type SmsOutcome,
} from './signingApi';
import {
  adopt,
  advance,
  attemptFinish,
  markSaved,
  blockedMessage,
  canFinish,
  defaultBox,
  displayOf,
  isEditorField,
  isLocked,
  isRadio,
  emptyCaption,
  fieldAnnouncement,
  fieldLabel,
  initialState,
  isFilled,
  primaryAction,
  profileOfferOf,
  profileOffersOf,
  requiredDone,
  requiredFields,
  setText,
  shownSigningFields,
  tapField,
  takeProfileOffer,
  takeProfileOffers,
  takeReuseValues,
  type SigningField,
  type SigningState,
} from './signingMachine';
import { fieldHitSlop } from './fieldHitSlop';
import { ReportSheet, type ReportSendResult } from '../../screens/envelope/ReportSheet';
import { CheckboxField } from './CheckboxField';
import type { ReportReasonKey } from '../inbox/inboxReport';
import { useReducedMotion } from './useReducedMotion';
import { CORRECTION_IN_PROGRESS_COPY, CORRECTION_IN_PROGRESS_TITLE, FINISH_LATER_COPY, PROFILE_OFFER_COPY, REUSE_OFFER_COPY, fieldValueRefusalText, isFromLastCopy, reuseBannerShown, signerFieldTooltip, signerInputKind, signerTextFit } from '@aramo/sign-client';
import { SignerText } from './SignerText';
import { ZoomablePages } from './ZoomablePages';

type Phase =
  | { kind: 'loading' }
  | { kind: 'consent'; disclosure: Disclosure }
  | { kind: 'fields' }
  | { kind: 'signed'; completed: boolean; at: string }
  | { kind: 'declined' }
  /** B3 — handed to someone else; this link no longer works. */
  | { kind: 'delegated'; name: string }
  /** UAT SEC-04 — the sender set an access code; asked before anything is shown. */
  | { kind: 'accesscode' }
  /** The sender asked for a code texted to this recipient, or an identity check. */
  | { kind: 'smscode' }
  | { kind: 'identity' }
  | { kind: 'ended'; message: string; title?: string }
  | { kind: 'waiting'; message: string }
  | { kind: 'error'; message: string; title?: string };

export interface SigningFlowProps {
  readonly session: GuestSigningSession | null;
  /** From the inbox item or account, when known (never from other recipients). */
  readonly senderName?: string | null;
  readonly subject?: string | null;
  /** The signer's name for SIGNER_NAME fields and the typed signature default. */
  readonly signerName: string;
  /** Signed in: saved defaults can be offered and saved. */
  readonly signedIn: boolean;
  /** Emailed-link flow while signed in: add this envelope to the user's inbox (claim). */
  readonly onClaim?: () => Promise<string | null>;
  /**
   * UAT SIG-14 — offer "Report this envelope" (a recipient's emailed or inbox document;
   * never the user's own Sign-now document or an in-person session on the host's device).
   */
  readonly canReport?: boolean;
  readonly onViewCertificate?: () => void;
  readonly onDone: () => void;
  /**
   * FINISH-LATER-1 (LOCKED) FL-1 / FL-5 — a recipient may leave and come back: shown before
   * "Decline to sign" (consent step and the More sheet). It calls nothing on the server (every
   * field is saved as it is filled); the screen closes with its own saved message. Not passed for
   * the user's own Sign-now document (D-3) or an in-person session on the host's device.
   */
  readonly onFinishLater?: () => void;
  /** Lets the screen put Finish in the navigation bar (handoff §4.4). */
  readonly onHeaderFinish?: (
    h: { visible: boolean; enabled: boolean; onPress: () => void } | null,
  ) => void;
  /**
   * Hosted (in-person) session (M-A5 §3.4): the signer types their name to confirm who
   * they are before accepting; it is sent as `attested_name` with the acceptance.
   */
  readonly attestName?: boolean;
  /**
   * The device's biometric confirmation before Finish (default on, per the user's
   * preference). Off for a hosted session: the device belongs to the host, not the signer.
   */
  readonly deviceConfirm?: boolean;
}

/** The typed name must have at least this many characters (M-A5 §3.4). */
export const ATTESTED_NAME_MIN = 2;

type Action = { type: 'set'; state: SigningState };

function reducer(_s: SigningState, a: Action): SigningState {
  return a.state;
}

const EMPTY: SigningState = { fields: [], values: {}, currentId: null, adopted: {} };

export function SigningFlow(props: SigningFlowProps) {
  const {
    session,
    senderName,
    subject,
    signerName,
    signedIn,
    onClaim,
    canReport = false,
    onViewCertificate,
    onDone,
    onHeaderFinish,
    attestName = false,
    deviceConfirm = true,
  } = props;
  const t = useTheme();
  const toast = useToast();
  const insets = useSafeAreaInsets();
  const { kv, workspace } = useServices();
  const online = useOnline();
  const reduceMotion = useReducedMotion();
  const { width } = useWindowDimensions();
  const pageWidth = Math.max(200, width - 24);

  const [phase, setPhase] = useState<Phase>(
    session ? { kind: 'loading' } : { kind: 'ended', message: SIGNING_COPY.ended },
  );
  const [consented, setConsented] = useState(false);
  const [attested, setAttested] = useState('');
  const [disclosureOpen, setDisclosureOpen] = useState(false);
  const [view, setView] = useState<SignerView | null>(null);
  // SIGN-REUSE-VALUES-1 — whether the signer chose on the offer (Use or Start blank: the banner is
  // gone for this envelope's screen) and the values filled from it (marked until changed).
  const [reuseChosen, setReuseChosen] = useState(false);
  const [reused, setReused] = useState<Readonly<Record<string, string>>>({});
  const [sources, setSources] = useState<Record<string, string | null>>({});
  const [state, dispatch] = useReducer(reducer, EMPTY);
  // The latest state for event handlers; written only by commit(), never during render.
  const stateRef = useRef(EMPTY);
  const commit = useCallback((s: SigningState) => {
    stateRef.current = s;
    dispatch({ type: 'set', state: s });
  }, []);
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  // Save as you go (web / app consistency, PO 2026-11-25): each changed answer is sent to the
  // server, one send at a time (a change during a send is sent right after it). Offline or on a
  // failure the answers stay on the device and go with the next change or at Finish.
  const saving = useRef<Promise<void> | null>(null);
  const saveAgain = useRef(false);
  const saveNow = useCallback((): Promise<void> => {
    if (!session) return Promise.resolve();
    if (saving.current) {
      saveAgain.current = true;
      return saving.current;
    }
    const run = (async () => {
      try {
        do {
          saveAgain.current = false;
          await saveAnswers(session, stateRef.current, (f) => commit(markSaved(stateRef.current, f)));
        } while (saveAgain.current);
      } catch {
        // Kept on the device; sent with the next change or at Finish (which reports errors).
      } finally {
        saving.current = null;
      }
    })();
    saving.current = run;
    return run;
  }, [session, commit]);
  const [adoptFor, setAdoptFor] = useState<{ fieldId: string | null; target: AdoptTarget } | null>(
    null,
  );
  const [textFor, setTextFor] = useState<{ fieldId: string; initial: string } | null>(null);
  const [declineOpen, setDeclineOpen] = useState(false);
  const [declineError, setDeclineError] = useState<string | null>(null);
  const [delegateOpen, setDelegateOpen] = useState(false);
  // UAT SIG-14 — "Report this envelope" (the same public report route and reasons as the web).
  const [reportOpen, setReportOpen] = useState(false);
  const [reportBusy, setReportBusy] = useState(false);
  async function report(reason: ReportReasonKey | null, note: string): Promise<ReportSendResult> {
    if (!session) return { kind: 'error', message: SIGNING_REPORT_COPY.failed };
    setReportBusy(true);
    const outcome = await reportFromSigning(session, reason, note);
    setReportBusy(false);
    if (outcome === 'sent' || outcome === 'already') return { kind: outcome };
    return { kind: 'error', message: SIGNING_REPORT_COPY[outcome] };
  }
  const [delegateError, setDelegateError] = useState<string | null>(null);
  const [delegateName, setDelegateName] = useState('');
  const [delegateEmail, setDelegateEmail] = useState('');
  const [delegateReason, setDelegateReason] = useState('');
  const [saved, setSaved] = useState<SavedMarks | null>(null);
  const [claimState, setClaimState] = useState<'idle' | 'busy' | 'done'>('idle');
  const [claimMessage, setClaimMessage] = useState<string | null>(null);

  const scrollRef = useRef<ScrollView>(null);
  // Android pinch zoom factor (iOS zooms natively): scroll targets scale with it.
  const zoomRef = useRef(1);
  const docY = useRef<Record<string, number>>({});
  const pageY = useRef<Record<string, Record<number, number>>>({});
  const layouts = useRef<Record<string, PageLayout>>({});
  const fieldRefs = useRef<Record<string, View | null>>({});
  // M-A12 W1-C — page navigation, Find and the overflow menu.
  const [pageIdx, setPageIdx] = useState(0);
  const [moreOpen, setMoreOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const docIds = (view?.documents ?? []).map((d) => d.document_id).join('|');
  const findDocs = useMemo<readonly FindDoc[]>(
    () =>
      docIds
        ? docIds.split('|').map((id) => ({
            docKey: id,
            load: session ? () => signerTextLayer(session, id) : null,
          }))
        : [],
    [docIds, session],
  );
  const find = useFind(findDocs);

  const fail = useCallback((e: unknown) => {
    const kind = classifySigningError(e);
    if (kind === 'access_code') setPhase({ kind: 'accesscode' });
    else if (kind === 'access_code_locked')
      setPhase({ kind: 'ended', title: ACCESS_CODE_COPY.lockedTitle, message: ACCESS_CODE_COPY.lockedBody });
    else if (kind === 'sms_code') setPhase({ kind: 'smscode' });
    else if (kind === 'sms_locked')
      setPhase({ kind: 'ended', title: SMS_CODE_COPY.lockedTitle, message: SMS_CODE_COPY.lockedBody });
    else if (kind === 'identity') setPhase({ kind: 'identity' });
    else if (kind === 'identity_locked')
      setPhase({ kind: 'ended', title: IDENTITY_COPY.lockedTitle, message: IDENTITY_COPY.lockedBody });
    else if (kind === 'ended') setPhase({ kind: 'ended', message: SIGNING_COPY.ended });
    else if (kind === 'not_your_turn') setPhase({ kind: 'waiting', message: waitingForCopy(e) });
    else if (kind === 'executed') setPhase({ kind: 'ended', message: SIGNING_COPY.executed });
    // SIGN-CORRECT-1 A2 (UAT PR #1203) — the same words as web; Try again reopens once it ends.
    else if (kind === 'paused') setPhase({ kind: 'error', title: CORRECTION_IN_PROGRESS_TITLE, message: CORRECTION_IN_PROGRESS_COPY });
    else
      setPhase({
        kind: 'error',
        message:
          kind === 'network' ? SIGNING_COPY.submitFailed : 'Something went wrong. Try again.',
      });
  }, []);

  // Open: exchange + current disclosure (consent is shown every time, never pre-checked).
  useEffect(() => {
    if (!session) return undefined;
    let live = true;
    openSigning(session).then(
      (d) => {
        if (live) setPhase({ kind: 'consent', disclosure: d });
      },
      (e: unknown) => {
        if (live) fail(e);
      },
    );
    return () => {
      live = false;
    };
  }, [session, fail]);

  function open(): void {
    if (!session) return;
    setPhase({ kind: 'loading' });
    setConsented(false);
    openSigning(session).then((d) => setPhase({ kind: 'consent', disclosure: d }), fail);
  }

  useEffect(() => {
    if (!signedIn) return;
    loadSavedMarks(workspace).then(setSaved, () => setSaved(null));
  }, [signedIn, workspace]);

  async function accept(d: Disclosure): Promise<void> {
    if (!session) return;
    setBusy(true);
    try {
      const v = await acceptAndLoad(session, d, attestName ? attested : undefined);
      setView(v);
      commit(initialState(v.fields, v.documents, v.dateFormat, v.profilePrefill));
      setPhase({ kind: 'fields' });
      for (const doc of v.documents) {
        loadSource(session, doc.document_id).then(
          (b64) => setSources((m) => ({ ...m, [doc.document_id]: b64 })),
          (e: unknown) => {
            if (classifySigningError(e) === 'ended' || classifySigningError(e) === 'paused') fail(e);
            else setSources((m) => ({ ...m, [doc.document_id]: null }));
          },
        );
      }
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  }

  const focusField = useCallback(
    (id: string | null) => {
      if (!id) return;
      const f = stateRef.current.fields.find((x) => x.field_id === id);
      const layout = f ? layouts.current[`${f.document_id}:${f.page_number}`] : undefined;
      if (f && layout) {
        const top =
          (docY.current[f.document_id] ?? 0) +
          (pageY.current[f.document_id]?.[f.page_number] ?? 0) +
          boxOnPage(f, layout, defaultBox(f.field_type)).top;
        scrollRef.current?.scrollTo({
          y: Math.max(0, top * zoomRef.current - 150),
          animated: !reduceMotion,
        });
      }
      const node = fieldRefs.current[id] ? findNodeHandle(fieldRefs.current[id]) : null;
      if (node)
        setTimeout(() => AccessibilityInfo.setAccessibilityFocus(node), reduceMotion ? 0 : 350);
    },
    [reduceMotion],
  );

  function onTap(f: SigningField): void {
    const { state: next, effect } = tapField(stateRef.current, f.field_id, { signerName });
    commit(next);
    if (effect.kind === 'adopt') setAdoptFor({ fieldId: effect.fieldId, target: effect.target });
    else if (effect.kind === 'text') {
      setTextFor({ fieldId: effect.fieldId, initial: effect.initial });
    }
    // UAT TPL-05 — a fill never scrolls the page (as on the web page): the signer stays where
    // they are; Start / Next field / a blocked Finish are what move the screen.
  }

  async function onAdopted(r: AdoptResult): Promise<void> {
    const target = adoptFor?.target ?? 'SIGNATURE';
    const next = adopt(stateRef.current, target, r.mark, adoptFor?.fieldId ?? null);
    commit(next);
    setAdoptFor(null);
    if (r.saveDefault && signedIn) {
      saveDefaultMark(workspace, target, r.mark, r.typedName).then(
        () =>
          toast.show(target === 'SIGNATURE' ? 'Default signature saved' : 'Default initials saved'),
        () => undefined,
      );
    }
  }

  // SIG-11 A1-3 — "Fill from my profile": every offer fills its empty field in one tap; the
  // values are ordinary answers from here on (editable, saved as you go).
  function onFillFromProfile(): void {
    const { state: next, count } = takeProfileOffers(stateRef.current);
    if (count === 0) return;
    commit(next);
    toast.show(PROFILE_OFFER_COPY.filled(count));
  }

  // SIGN-REUSE-VALUES-1 (P-1) — "Use": the server records the choice (keys only) and returns the
  // values; they fill the empty fields here and are saved as you go (each through the per-field
  // fill). "Start blank" only dismisses: nothing is sent.
  async function onUseLastCopy(): Promise<void> {
    const offer = view?.reuseOffer ?? null;
    if (!session || offer === null) return;
    setReuseChosen(true);
    let values: Awaited<ReturnType<typeof requestReuseValues>>;
    try {
      values = await requestReuseValues(session, offer.source_envelope_id);
    } catch (e) {
      if (classifySigningError(e) === 'ended' || classifySigningError(e) === 'paused') return fail(e);
      toast.show(REUSE_OFFER_COPY.unavailable);
      return;
    }
    const { state: next, filled } = takeReuseValues(stateRef.current, values);
    const count = Object.keys(filled).length;
    if (count === 0) return;
    setReused((m) => ({ ...m, ...filled }));
    commit(next);
    toast.show(REUSE_OFFER_COPY.filled(count));
  }

  // SIG-11 A1-3 — one field's hint: fills only that field.
  function onTakeOffer(fieldId: string): void {
    const next = takeProfileOffer(stateRef.current, fieldId);
    commit(next);
    setTextFor(null);
  }

  function onNext(): void {
    const next = advance(stateRef.current);
    commit(next);
    focusField(next.currentId);
  }

  const finish = useCallback(async () => {
    if (!session) return;
    const check = attemptFinish(stateRef.current);
    if (check.blocked) {
      commit(check.state);
      // FIELD-PARITY-1 P3 — a group rule (a radio group needs one choice) is named as such.
      toast.show(blockedMessage(check.state) ?? SIGNING_COPY.incomplete);
      focusField(check.state.currentId);
      return;
    }
    // No offline signing (directive §9): values stay on the device until connected.
    if (!online) {
      setSubmitError(SIGNING_COPY.offline);
      return;
    }
    const pref = deviceConfirm ? await biometricConfirmPref.get(kv).catch(() => false) : false;
    if (pref) {
      const cap = await biometricCapability().catch(() => null);
      if (cap?.available) {
        const ok = await confirmLocally('Confirm it’s you to finish signing').catch(() => false);
        if (!ok) return; // stay on the page
      }
    }
    setBusy(true);
    setSubmitError(null);
    try {
      // A save still in flight finishes first, so Finish never sends an answer twice at once.
      await saving.current;
      const r = await submitSigning(session, stateRef.current, commit);
      setPhase({
        kind: 'signed',
        completed: r.envelopeStatus === 'COMPLETED',
        at: new Date().toISOString(),
      });
    } catch (e) {
      const kind = classifySigningError(e);
      if (kind === 'network' || kind === 'error') setSubmitError(SIGNING_COPY.submitFailed);
      else if (kind === 'value_refused') {
        // FIELD-PARITY-1 P3 — the server refused one value: name it in plain words and take
        // the signer to that field (every value already stored stays stored).
        const r = fieldRefusalOf(e);
        const f = r?.fieldId ? stateRef.current.fields.find((x) => x.field_id === r.fieldId) : undefined;
        setSubmitError(fieldValueRefusalText(r?.reason, f ?? null, { date_format: stateRef.current.dateFormat ?? null }));
        if (f) {
          commit({ ...stateRef.current, currentId: f.field_id });
          focusField(f.field_id);
        }
      } else if (kind === 'incomplete') {
        setSubmitError(incompleteCopy(e));
        const next = advance(stateRef.current);
        commit(next);
        focusField(next.currentId);
      } else fail(e);
    } finally {
      setBusy(false);
    }
  }, [session, online, kv, toast, focusField, fail, commit, deviceConfirm]);

  const fieldsPhase = phase.kind === 'fields';
  // Save as you go: after each change to the answers, while signing and online.
  useEffect(() => {
    if (fieldsPhase && online && !busy) void saveNow();
  }, [state.values, fieldsPhase, online, busy, saveNow]);
  const finishEnabled = fieldsPhase && canFinish(state) && !busy;
  useEffect(() => {
    onHeaderFinish?.(
      fieldsPhase ? { visible: true, enabled: finishEnabled, onPress: () => void finish() } : null,
    );
  }, [fieldsPhase, finishEnabled, finish, onHeaderFinish]);

  async function decline(reason: string): Promise<void> {
    if (!session) return;
    if (!online) {
      setDeclineError('You’re offline. Connect to decline.');
      return;
    }
    setBusy(true);
    setDeclineError(null);
    try {
      await declineSigning(session, reason);
      setDeclineOpen(false);
      toast.show('You declined to sign');
      setPhase({ kind: 'declined' });
    } catch (e) {
      const kind = classifySigningError(e);
      if (kind === 'network' || kind === 'error')
        setDeclineError('Couldn’t decline. Check your connection and try again.');
      else {
        setDeclineOpen(false);
        fail(e);
      }
    } finally {
      setBusy(false);
    }
  }

  // B3 (Feature-Parity §1.17) — hand this signature to another person.
  async function delegate(): Promise<void> {
    if (!session) return;
    const input = { name: delegateName, email: delegateEmail, reason: delegateReason };
    if (!validDelegate(input)) {
      setDelegateError(DELEGATE_COPY.invalid);
      return;
    }
    if (!online) {
      setDelegateError('You’re offline. Connect to send.');
      return;
    }
    setBusy(true);
    setDelegateError(null);
    try {
      await delegateSigning(session, input);
      // The link is revoked by the server: forget the token here too.
      session.discard();
      setDelegateOpen(false);
      setPhase({ kind: 'delegated', name: input.name.trim() });
    } catch (e) {
      const msg = delegateRefusalCopy(e);
      if (msg === null) {
        setDelegateOpen(false);
        fail(e);
      } else setDelegateError(msg);
    } finally {
      setBusy(false);
    }
  }

  async function claim(): Promise<void> {
    if (!onClaim) return;
    setClaimState('busy');
    const msg = await onClaim();
    setClaimMessage(msg);
    setClaimState(msg === null ? 'done' : 'idle');
  }

  const from = senderName?.trim() ? senderName.trim() : 'The sender';

  if (phase.kind === 'accesscode' && session) {
    return (
      <AccessCodeStep
        onSubmit={async (code) => {
          try {
            const r = await submitAccessCode(session, code);
            if (r.kind === 'ok') open();
            return r.kind === 'incorrect' ? accessCodeWrongText(r.left) : null;
          } catch (e) {
            if (classifySigningError(e) === 'network') return SIGNING_COPY.submitFailed;
            fail(e);
            return null;
          }
        }}
        online={online}
      />
    );
  }

  if (phase.kind === 'smscode' && session) {
    return (
      <SmsCodeStep
        loadStatus={() => signerCodeStatus(session)}
        send={(method) => sendSignerCode(session, method)}
        verify={(method, code) => verifySignerCode(session, method, code)}
        onVerified={open}
        onLocked={() =>
          setPhase({ kind: 'ended', title: SMS_CODE_COPY.lockedTitle, message: SMS_CODE_COPY.lockedBody })
        }
        online={online}
      />
    );
  }
  if (phase.kind === 'identity' && session) {
    return (
      <IdentityStep
        start={() => startIdentityCheck(session)}
        status={() => identityCheckStatus(session)}
        onVerified={open}
        onLocked={() =>
          setPhase({ kind: 'ended', title: IDENTITY_COPY.lockedTitle, message: IDENTITY_COPY.lockedBody })
        }
        onError={fail}
        online={online}
      />
    );
  }

  // ── End states ──
  if (phase.kind === 'loading') {
    return (
      <View style={[styles.center, { backgroundColor: t.color.screen }]}>
        <ActivityIndicator color={t.color.accent} accessibilityLabel="Loading" />
      </View>
    );
  }
  if (
    phase.kind === 'ended' ||
    phase.kind === 'waiting' ||
    phase.kind === 'error' ||
    phase.kind === 'declined' ||
    phase.kind === 'delegated'
  ) {
    const title =
      phase.kind === 'waiting'
        ? phase.message
        : phase.kind === 'delegated'
          ? 'Handed off'
          : phase.kind === 'declined'
          ? 'You declined to sign'
          : phase.kind === 'ended'
            ? (phase.title ?? 'This link can’t be used')
            : (phase.title ?? 'Couldn’t open this envelope');
    const body =
      phase.kind === 'waiting'
        ? 'It’s not your turn to sign yet. You’ll get an email when it is.'
        : phase.kind === 'delegated'
          ? delegatedCopy(phase.name)
          : phase.kind === 'declined'
          ? `${from} is told you declined, and the envelope stops for everyone.`
          : phase.message;
    return (
      <View
        style={[styles.end, { backgroundColor: t.color.screen }]}
        testID={`signing-${phase.kind}`}
      >
        <Text
          accessibilityRole="header"
          style={[styles.endTitle, { color: t.color.text, fontFamily: t.font.family }]}
        >
          {title}
        </Text>
        <Text style={[styles.endBody, { color: t.color.textSecondary, fontFamily: t.font.family }]}>
          {body}
        </Text>
        {phase.kind === 'error' ? (
          <Button title="Try again" onPress={open} disabled={!online} />
        ) : null}
        <Button title="Done" variant="secondary" onPress={onDone} />
      </View>
    );
  }
  if (phase.kind === 'signed') {
    return (
      <View style={[styles.end, { backgroundColor: t.color.screen }]} testID="signing-signed">
        <View style={[styles.signedMark, { backgroundColor: t.color.success }]}>
          <Svg
            width={40}
            height={40}
            viewBox="0 0 24 24"
            fill="none"
            stroke="#FFFFFF"
            strokeWidth={2.6}
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <Path d="M5 12l5 5 9-10" />
          </Svg>
        </View>
        <Text
          accessibilityRole="header"
          style={[styles.endTitle, { color: t.color.text, fontFamily: t.font.family }]}
        >
          You signed
        </Text>
        <Text style={[styles.endBody, { color: t.color.textSecondary, fontFamily: t.font.family }]}>
          {phase.completed
            ? 'Everyone has signed. The completed copy and certificate are ready.'
            : 'Waiting on the other signers. We’ll let you know when they sign.'}
        </Text>
        <Text style={{ color: t.color.textTertiary, fontSize: 13 }}>{dateTime(phase.at)}</Text>
        {phase.completed && onViewCertificate ? (
          <Button title="View certificate" variant="secondary" onPress={onViewCertificate} />
        ) : null}
        {onClaim && claimState !== 'done' ? (
          <Button
            title="Save to my inbox"
            variant="secondary"
            busy={claimState === 'busy'}
            disabled={!online}
            onPress={() => void claim()}
          />
        ) : null}
        {claimMessage ? (
          <Text style={{ color: t.color.textSecondary, textAlign: 'center' }}>{claimMessage}</Text>
        ) : null}
        <Button title="Done" onPress={onDone} />
      </View>
    );
  }

  // ── Consent ──
  if (phase.kind === 'consent') {
    const d = phase.disclosure;
    return (
      <View style={{ flex: 1, backgroundColor: t.color.screen }}>
        <ScrollView contentContainerStyle={styles.consent}>
          <Text style={{ color: t.color.textSecondary, fontSize: 15, fontFamily: t.font.family }}>
            {senderName ? `${from} sent you documents to sign` : 'You’ve been asked to sign'}
          </Text>
          {subject ? (
            <Text
              accessibilityRole="header"
              style={{ color: t.color.text, fontFamily: t.font.family, ...t.type.detailTitle }}
            >
              {subject}
            </Text>
          ) : null}
          {d.message ? (
            <Card style={styles.quote}>
              {/* Sender-supplied plain text (M-A3 §3): rendered as text, never markup. */}
              <Text
                style={{ color: t.color.text, fontSize: 15, lineHeight: 21, fontStyle: 'italic' }}
              >{`“${d.message}”`}</Text>
            </Card>
          ) : null}
          {onClaim && claimState !== 'done' ? (
            <Card style={styles.quote}>
              <Text style={{ color: t.color.text, fontSize: 15 }}>
                Keep this envelope in your Aramo Sign inbox.
              </Text>
              <Button
                title="Save to my inbox"
                variant="secondary"
                busy={claimState === 'busy'}
                disabled={!online}
                onPress={() => void claim()}
              />
              {claimMessage ? (
                <Text style={{ color: t.color.textSecondary }}>{claimMessage}</Text>
              ) : null}
            </Card>
          ) : null}
          {attestName ? (
            <TextField
              label="Type your full name to confirm it’s you"
              value={attested}
              onChangeText={setAttested}
              autoCapitalize="words"
              autoCorrect={false}
              testID="attested-name"
              accessibilityHint="Your name is kept with your agreement to sign electronically"
            />
          ) : null}
          <CheckRow
            testID="consent-check"
            checked={consented}
            onToggle={() => setConsented((c) => !c)}
            accessibilityLabel="I agree to use electronic records and signatures"
          >
            <Text
              style={{
                color: t.color.text,
                fontSize: 15,
                lineHeight: 21,
                fontFamily: t.font.family,
              }}
            >
              I agree to use electronic records and signatures.{' '}
              <Text
                accessibilityRole="link"
                onPress={() => setDisclosureOpen(true)}
                style={{ color: t.color.accent, fontWeight: '600' }}
              >
                Read the disclosure
              </Text>
            </Text>
          </CheckRow>
          {!online ? <Banner tone="offline" body="You’re offline. Connect to continue." /> : null}
          <Button
            testID="consent-continue"
            title="Continue"
            disabled={
              !consented || !online || (attestName && attested.trim().length < ATTESTED_NAME_MIN)
            }
            busy={busy}
            onPress={() => void accept(d)}
          />
          {props.onFinishLater ? (
            <Button
              testID="consent-finish-later"
              title={FINISH_LATER_COPY.action}
              variant="text"
              onPress={props.onFinishLater}
              accessibilityLabel={FINISH_LATER_COPY.action}
              style={{ alignSelf: 'center' }}
            />
          ) : null}
          <Button
            title="Decline to sign"
            variant="text"
            onPress={() => setDeclineOpen(true)}
            accessibilityLabel="Decline to sign"
            style={{ alignSelf: 'center' }}
          />
        </ScrollView>
        <Sheet
          visible={disclosureOpen}
          onClose={() => setDisclosureOpen(false)}
          title="Electronic records and signatures"
        >
          <Text
            style={{ color: t.color.textSecondary, fontSize: 13 }}
          >{`Version ${d.disclosure_version}`}</Text>
          <Text style={{ color: t.color.text, fontSize: 15, lineHeight: 22 }}>{d.text}</Text>
          <Button title="Close" variant="secondary" onPress={() => setDisclosureOpen(false)} />
        </Sheet>
        <ReasonSheet
          visible={declineOpen}
          title="Decline to sign?"
          body={`${from} is told you declined, and the envelope stops for everyone.`}
          confirmLabel="Decline"
          placeholder="Reason (required)"
          busy={busy}
          error={declineError}
          onConfirm={(r) => void decline(r)}
          onClose={() => setDeclineOpen(false)}
        />
      </View>
    );
  }

  // ── Fields ──
  const req = requiredFields(state).length;
  // SIG-11 A1-3 — the banner shows only while an offer matches an empty, shown, editable field.
  const offers = profileOffersOf(state);
  // SIGN-REUSE-VALUES-1 — the banner shows while the offer has a value for an empty field and the
  // signer has not chosen (the shared rule).
  const reuseOffer = view?.reuseOffer ?? null;
  const reuseShown = reuseBannerShown(reuseOffer, reuseChosen, (id) => state.values[id] === undefined);
  const fromLastCopy = (id: string): boolean => isFromLastCopy(reused, id, state.values[id]?.value);
  const done = requiredDone(state);
  const action = primaryAction(state);
  const docs = [...(view?.documents ?? [])].sort((a, b) => a.ordinal - b.ordinal);
  const pageList: { docId: string; page: number }[] = [];
  for (const doc of docs) {
    const src = sources[doc.document_id];
    const n = src ? (pageSizesFromBase64(src)?.length ?? 0) : 0;
    for (let i = 0; i < n; i += 1) pageList.push({ docId: doc.document_id, page: i });
  }
  const pageTop = (docId: string, page: number) =>
    ((docY.current[docId] ?? 0) + (pageY.current[docId]?.[page] ?? 0)) * zoomRef.current;
  const onPagesScroll = (y: number, viewport: number) => {
    if (pageList.length === 0) return;
    const i = pageInView(pageList.map((p) => pageTop(p.docId, p.page)), y, viewport);
    if (i !== pageIdx) setPageIdx(i);
  };
  const goToPage = (i: number) => {
    const p = pageList[i];
    if (!p) return;
    setPageIdx(i);
    scrollRef.current?.scrollTo({ y: Math.max(0, pageTop(p.docId, p.page) - 8), animated: !reduceMotion });
  };
  const showMatch = (m: ReturnType<typeof find.next>) => {
    if (!m) return;
    const layout = layouts.current[`${m.docKey}:${m.page}`];
    const dy = layout ? (m.rects[0]?.y ?? 0) * layout.height * zoomRef.current : 0;
    scrollRef.current?.scrollTo({ y: Math.max(0, pageTop(m.docKey, m.page) + dy - 120), animated: !reduceMotion });
  };
  const openMore = (fn: () => void) => () => {
    setMoreOpen(false);
    fn();
  };

  function renderOverlay(documentId: string, index: number, layout: PageLayout) {
    layouts.current[`${documentId}:${index}`] = layout;
    const marks = find.highlights(documentId, index);
    const highlight = marks.length ? (
      <HighlightOverlay key="find" rects={marks} width={layout.width} height={layout.height} />
    ) : null;
    // FIELD-PARITY-2 B-6 — only the fields the signer's answers show are drawn (a hidden field is
    // not rendered, so it is never focusable nor read by VoiceOver / TalkBack).
    const onPage = shownSigningFields(state).filter((f) => f.document_id === documentId && f.page_number === index);
    // UAT SIG-03 — touch areas never overlap a neighbouring field's.
    const boxes = new Map(onPage.map((f) => [f.field_id, boxOnPage(f, layout, defaultBox(f.field_type))] as const));
    const allBoxes = [...boxes.values()];
    // TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 7b — the fields other recipients completed (they
    // have SIGNED), drawn read-only in the locked style; never this signer's fields, never a target.
    const others = (view?.completedByOthers ?? [])
      .filter((f) => f.document_id === documentId && f.page_number === index)
      .map((f) => {
        const box = boxOnPage(f, layout, defaultBox(f.field_type));
        const shown = displayOf(f, { value: f.value ?? '' }, state.dateFormat ?? null);
        return (
          <View
            key={`other-${f.field_id}`}
            testID={`completed-${f.field_id}`}
            accessible
            accessibilityLabel={`${f.label ?? f.field_type}${shown?.kind === 'text' ? `: ${shown.text}` : ''}, completed by another signer`}
            style={[
              styles.field,
              { left: box.left, top: box.top, width: box.width, height: box.height },
              { borderWidth: 1, borderColor: t.color.separator, backgroundColor: 'rgba(255,255,255,0.6)' },
            ]}
          >
            {shown?.kind === 'image' ? (
              <Image source={{ uri: shown.text }} style={styles.fieldImage} resizeMode="contain" accessibilityIgnoresInvertColors />
            ) : shown?.kind === 'text' ? (
              <SignerText
                text={shown.text}
                fit={signerTextFit({ value: shown.text, fieldType: f.field_type, box: { width: box.width / layout.scale, height: box.height / layout.scale }, pxPerPoint: layout.scale, fixedSize: f.font_size })}
                boxHeight={box.height}
              />
            ) : shown ? (
              <Text numberOfLines={1} adjustsFontSizeToFit style={{ color: '#0B1F6B', fontSize: Math.max(9, Math.min(16, box.height * 0.6)), ...(shown.kind === 'script' ? { fontFamily: SCRIPT_FONT } : null) }}>
                {shown.text}
              </Text>
            ) : null}
          </View>
        );
      });
    return [highlight, ...others, ...onPage
      .flatMap((f) => {
        const box = boxes.get(f.field_id) ?? boxOnPage(f, layout, defaultBox(f.field_type));
        const v = state.values[f.field_id];
        const shown = displayOf(f, v, state.dateFormat ?? null);
        const locked = isLocked(f);
        const tooltip = signerFieldTooltip(f);
        const current = state.currentId === f.field_id;
        const filled = isFilled(state, f.field_id);
        const slop = fieldHitSlop(box, allBoxes, t.size.minTouch);
        // UAT SIG-03 retest (web ≡ app) — a check box is the box itself: a plain square with
        // ✓ when checked. PO 2026-11-25 — no label is drawn on the page (inside or beside the
        // box): the label is its accessible name and its row in the field list, as on the web.
        // FIELD-PARITY-1 P3 T-5 — a radio option is the same control, drawn as a circle.
        if (f.field_type === 'CHECKBOX' || isRadio(f)) {
          return [
            <CheckboxField
              key={f.field_id}
              fieldId={f.field_id}
              box={box}
              checked={v?.value === 'true'}
              current={current}
              hitSlop={slop}
              shape={isRadio(f) ? 'circle' : 'box'}
              locked={locked}
              accessibilityLabel={`${fieldAnnouncement(state, f, signerName)}${fromLastCopy(f.field_id) ? `. ${REUSE_OFFER_COPY.marked}` : ''}`}
              {...(tooltip !== null ? { accessibilityHint: tooltip } : {})}
              onPress={() => onTap(f)}
              setRef={(r) => {
                fieldRefs.current[f.field_id] = r;
              }}
            />,
          ];
        }
        return [
          <Pressable
            key={f.field_id}
            ref={(r) => {
              fieldRefs.current[f.field_id] = r;
            }}
            testID={`field-${f.field_id}`}
            onPress={() => onTap(f)}
            disabled={locked}
            accessibilityRole="button"
            accessibilityLabel={`${fieldAnnouncement(state, f, signerName)}${fromLastCopy(f.field_id) ? `. ${REUSE_OFFER_COPY.marked}` : ''}`}
            accessibilityState={locked ? { disabled: true } : undefined}
            accessibilityHint={
              locked
                ? tooltip ?? undefined
                : [tooltip, isEditorField(f) ? 'Double tap to edit' : filled ? 'Double tap to clear' : 'Double tap to fill'].filter((x) => x !== null).join('. ')
            }
            hitSlop={slop}
            style={[
              styles.field,
              { left: box.left, top: box.top, width: box.width, height: box.height },
              locked
                ? { borderWidth: 1, borderColor: t.color.separator, backgroundColor: 'rgba(255,255,255,0.6)' }
                : filled
                ? {
                    borderWidth: 1,
                    borderColor: 'rgba(2,42,192,0.30)',
                    backgroundColor: 'rgba(2,42,192,0.04)',
                  }
                : {
                    borderWidth: 1.5,
                    borderStyle: 'dashed',
                    borderColor: t.color.accent,
                    backgroundColor: 'rgba(2,42,192,0.09)',
                  },
              current ? styles.current : null,
              // SIGN-REUSE-VALUES-1 — filled from the last copy: marked until the signer changes it.
              fromLastCopy(f.field_id) ? { borderStyle: 'dotted', borderColor: t.color.accent } : null,
            ]}
          >
            {shown?.kind === 'image' ? (
              <Image
                source={{ uri: shown.text }}
                style={styles.fieldImage}
                resizeMode="contain"
                accessibilityIgnoresInvertColors
              />
            ) : shown?.kind === 'text' ? (
              // TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 7a — a typed value follows the PDF rule
              // (@aramo/sign-client signerTextFit, one rule with the web): at most 11pt scaled to the
              // page, a multi-line field wraps inside its box, single-line text keeps one line.
              <SignerText
                testID={`value-of-${f.field_id}`}
                text={shown.text}
                fit={signerTextFit({ value: shown.text, fieldType: f.field_type, box: { width: box.width / layout.scale, height: box.height / layout.scale }, pxPerPoint: layout.scale, fixedSize: f.font_size })}
                boxHeight={box.height}
              />
            ) : shown ? (
              <Text
                numberOfLines={1}
                adjustsFontSizeToFit
                style={{
                  color: '#0B1F6B',
                  fontSize: Math.max(9, Math.min(16, box.height * 0.6)),
                  ...(shown.kind === 'script' ? { fontFamily: SCRIPT_FONT } : null),
                }}
              >
                {shown.text}
              </Text>
            ) : (
              <Text
                numberOfLines={1}
                adjustsFontSizeToFit
                style={{
                  color: t.color.accent,
                  fontSize: Math.max(8, Math.min(13, box.height * 0.5)),
                  fontWeight: '600',
                }}
              >
                {emptyCaption(f)}
              </Text>
            )}
          </Pressable>,
        ];
      })];
  }

  return (
    <View style={{ flex: 1, backgroundColor: t.color.documentBackdrop }}>
      {!online ? (
        <View style={styles.offline}>
          <Banner tone="offline" body={SIGNING_COPY.offline} />
        </View>
      ) : null}
      <View
        style={[styles.toolbar, { backgroundColor: t.color.surface, borderBottomColor: t.color.separator }]}
      >
        {pageList.length > 0 ? (
          <PageNavigator
            current={pageIdx + 1}
            total={pageList.length}
            onPrev={() => goToPage(pageIdx - 1)}
            onNext={() => goToPage(pageIdx + 1)}
          />
        ) : (
          <View />
        )}
        <Pressable
          testID="signing-more"
          onPress={() => setMoreOpen(true)}
          accessibilityRole="button"
          accessibilityLabel="More"
          hitSlop={6}
          style={{ minWidth: t.size.minTouch, minHeight: t.size.minTouch, alignItems: 'center', justifyContent: 'center' }}
        >
          <Text style={{ color: t.color.text, fontSize: 22, fontWeight: '600' }}>…</Text>
        </Pressable>
      </View>
      {reuseShown && reuseOffer !== null ? (
        <View
          testID="reuse-offer-banner"
          accessibilityRole="summary"
          style={[styles.offer, { backgroundColor: t.color.surface, borderBottomColor: t.color.separator, minHeight: t.size.minTouch, flexDirection: 'row', alignItems: 'center', gap: 8 }]}
        >
          <Text style={{ flex: 1, color: t.color.text, fontSize: 15, fontFamily: t.font.family }}>
            {REUSE_OFFER_COPY.banner(reuseOffer.template_name, reuseOffer.source_completed_at)}
          </Text>
          <Pressable
            testID="reuse-offer-use"
            onPress={() => void onUseLastCopy()}
            disabled={busy}
            accessibilityRole="button"
            accessibilityLabel={REUSE_OFFER_COPY.use}
            hitSlop={6}
            style={{ minHeight: t.size.minTouch, justifyContent: 'center', paddingHorizontal: 6 }}
          >
            <Text style={{ color: t.color.accent, fontSize: 15, fontWeight: '600', fontFamily: t.font.family }}>{REUSE_OFFER_COPY.use}</Text>
          </Pressable>
          <Pressable
            testID="reuse-offer-blank"
            onPress={() => setReuseChosen(true)}
            accessibilityRole="button"
            accessibilityLabel={REUSE_OFFER_COPY.start_blank}
            hitSlop={6}
            style={{ minHeight: t.size.minTouch, justifyContent: 'center', paddingHorizontal: 6 }}
          >
            <Text style={{ color: t.color.textSecondary, fontSize: 15, fontFamily: t.font.family }}>{REUSE_OFFER_COPY.start_blank}</Text>
          </Pressable>
        </View>
      ) : null}
      {offers.length > 0 ? (
        <Pressable
          testID="profile-offer-banner"
          onPress={onFillFromProfile}
          accessibilityRole="button"
          accessibilityLabel={PROFILE_OFFER_COPY.banner}
          style={[styles.offer, { backgroundColor: t.color.surface, borderBottomColor: t.color.separator, minHeight: t.size.minTouch }]}
        >
          <Text style={{ color: t.color.accent, fontSize: 15, fontWeight: '600', fontFamily: t.font.family }}>
            {PROFILE_OFFER_COPY.banner}
          </Text>
        </Pressable>
      ) : null}
      {find.open ? (
        <FindBar
          query={find.query}
          onQuery={find.setQuery}
          status={find.status}
          canStep={find.matches.length > 1}
          onPrev={() => showMatch(find.prev())}
          onNext={() => showMatch(find.next())}
          onClose={find.close}
        />
      ) : null}
      <ZoomablePages
        ref={scrollRef}
        contentContainerStyle={styles.pages}
        onZoomChange={(z) => (zoomRef.current = z)}
        onScroll={onPagesScroll}
      >
        {docs.map((doc) => {
          const src = sources[doc.document_id];
          return (
            <View
              key={doc.document_id}
              onLayout={(e) => (docY.current[doc.document_id] = e.nativeEvent.layout.y)}
            >
              {src === undefined ? (
                <View
                  style={[styles.loadingPage, { width: pageWidth, backgroundColor: t.color.white }]}
                >
                  <ActivityIndicator
                    color={t.color.accent}
                    accessibilityLabel={`Loading ${doc.title}`}
                  />
                </View>
              ) : src === null ? (
                <View
                  style={[styles.loadingPage, { width: pageWidth, backgroundColor: t.color.white }]}
                >
                  <Text style={{ color: t.color.textSecondary, textAlign: 'center', padding: 16 }}>
                    {`${doc.title} couldn’t be loaded. Check your connection.`}
                  </Text>
                </View>
              ) : (
                <PdfPages
                  source={{ kind: 'base64', base64: src }}
                  width={pageWidth}
                  title={doc.title}
                  onPageLayout={(i, y) => {
                    pageY.current[doc.document_id] = {
                      ...(pageY.current[doc.document_id] ?? {}),
                      [i]: y,
                    };
                  }}
                  renderOverlay={(i, layout) => renderOverlay(doc.document_id, i, layout)}
                />
              )}
            </View>
          );
        })}
      </ZoomablePages>
      <View
        style={[
          styles.bar,
          {
            backgroundColor: t.color.surface,
            paddingBottom: Math.max(insets.bottom, 12),
            borderTopColor: t.color.separator,
            borderTopWidth: t.size.separatorWidth,
          },
        ]}
      >
        {submitError ? (
          <Text accessibilityRole="alert" style={{ color: t.color.destructive, fontSize: 14 }}>
            {submitError}
          </Text>
        ) : null}
        <View style={styles.barRow}>
          <View style={{ flex: 1, gap: 6 }}>
            <Text
              style={{ color: t.color.textSecondary, fontSize: 13 }}
              accessibilityLiveRegion="polite"
            >
              {`${done} of ${req} required fields`}
            </Text>
            <ProgressBar fraction={req === 0 ? 1 : done / req} color={t.color.accent} height={4} />
          </View>
          <Button
            testID="signing-primary"
            title={action === 'start' ? 'Start' : action === 'next' ? 'Next field' : 'Finish'}
            busy={busy}
            onPress={() => (action === 'finish' ? void finish() : onNext())}
            style={{ minWidth: 132 }}
          />
        </View>
      </View>
      <Sheet visible={moreOpen} onClose={() => setMoreOpen(false)} title="More">
        <Button
          testID="more-find"
          title="Find"
          variant="secondary"
          onPress={openMore(() => find.show())}
        />
        <Button
          testID="more-details"
          title="Document details"
          variant="secondary"
          onPress={openMore(() => setDetailsOpen(true))}
        />
        {props.onFinishLater ? (
          <Button testID="more-finish-later" title={FINISH_LATER_COPY.action} variant="secondary" onPress={openMore(props.onFinishLater)} />
        ) : null}
        <Button
          testID="more-decline"
          title="Decline to sign"
          variant="secondary"
          onPress={openMore(() => setDeclineOpen(true))}
        />
        {view?.canDelegate ? (
          <Button
            testID="delegate-open"
            title="Ask someone else to sign"
            variant="secondary"
            onPress={openMore(() => {
              setDelegateError(null);
              setDelegateOpen(true);
            })}
          />
        ) : null}
        {canReport && session ? (
          <Button
            testID="more-report"
            title="Report this envelope"
            variant="secondary"
            onPress={openMore(() => setReportOpen(true))}
          />
        ) : null}
        <Button
          testID="more-help"
          title="Help"
          variant="secondary"
          onPress={openMore(() => void WebBrowser.openBrowserAsync(WEB_LINKS.help).catch(() => undefined))}
        />
        <Button title="Close" variant="text" onPress={() => setMoreOpen(false)} />
      </Sheet>
      <ReportSheet visible={reportOpen} busy={reportBusy} onSend={report} onClose={() => setReportOpen(false)} />
      <Sheet visible={detailsOpen} onClose={() => setDetailsOpen(false)} title="Document details">
        {subject ? <Text style={{ color: t.color.text, fontSize: 16, fontWeight: '600' }}>{subject}</Text> : null}
        <Text style={{ color: t.color.textSecondary, fontSize: 14 }}>{`From ${from}`}</Text>
        {docs.map((d) => {
          const src = sources[d.document_id];
          const n = src ? (pageSizesFromBase64(src)?.length ?? 0) : 0;
          return (
            <Text key={d.document_id} style={{ color: t.color.text, fontSize: 15 }}>
              {n > 0 ? `${d.title} · ${n} ${n === 1 ? 'page' : 'pages'}` : d.title}
            </Text>
          );
        })}
        <Text style={{ color: t.color.textSecondary, fontSize: 14 }}>{`${done} of ${req} required fields done`}</Text>
        <Button title="Close" variant="text" onPress={() => setDetailsOpen(false)} />
      </Sheet>
      <Sheet visible={delegateOpen} onClose={() => setDelegateOpen(false)} title="Ask someone else to sign">
        <Text style={{ color: t.color.textSecondary, fontSize: 14, lineHeight: 20 }}>
          They get their own link by email. This link stops working for you.
        </Text>
        <TextField
          label="Name"
          testID="delegate-name"
          value={delegateName}
          onChangeText={setDelegateName}
          autoCapitalize="words"
        />
        <TextField
          label="Email"
          testID="delegate-email"
          value={delegateEmail}
          onChangeText={setDelegateEmail}
          autoCapitalize="none"
          keyboardType="email-address"
        />
        <TextField
          label="Reason"
          hint="(optional)"
          testID="delegate-reason"
          value={delegateReason}
          onChangeText={setDelegateReason}
          maxLength={DELEGATE_REASON_MAX}
          error={delegateError}
        />
        <Button
          testID="delegate-send"
          title="Send"
          busy={busy}
          disabled={delegateName.trim().length === 0 || delegateEmail.trim().length === 0}
          onPress={() => void delegate()}
        />
      </Sheet>
      <AdoptSignatureSheet
        visible={adoptFor !== null}
        target={adoptFor?.target ?? 'SIGNATURE'}
        mode="sign"
        defaultName={signerName}
        canSaveDefault={signedIn}
        saved={adoptFor?.target === 'INITIALS' ? saved?.initials : saved?.signature}
        onAdopt={onAdopted}
        onClose={() => setAdoptFor(null)}
      />
      <Sheet
        visible={textFor !== null}
        onClose={() => setTextFor(null)}
        title={sheetTitle(state.fields.find((f) => f.field_id === textFor?.fieldId) ?? null)}
      >
        {(() => {
          const f = textFor ? state.fields.find((x) => x.field_id === textFor.fieldId) : undefined;
          if (!textFor || !f) return null;
          // SIG-11 A1-3 — an empty profile field shows its offer; tapping it fills this field only.
          const offer = profileOfferOf(state, textFor.fieldId);
          return (
            <>
            {fromLastCopy(textFor.fieldId) ? (
              <Text testID="reused-mark" style={{ color: t.color.accent, fontSize: 13, fontStyle: 'italic', fontFamily: t.font.family }}>
                {REUSE_OFFER_COPY.marked}
              </Text>
            ) : null}
            {offer !== null ? (
              <Button
                testID="profile-offer-hint"
                title={PROFILE_OFFER_COPY.hint(offer)}
                variant="secondary"
                onPress={() => onTakeOffer(textFor.fieldId)}
              />
            ) : null}
            <FieldEditor
              key={textFor.fieldId}
              field={f}
              initial={textFor.initial}
              dateFormat={state.dateFormat ?? null}
              onSave={(value) => {
                const next = setText(stateRef.current, textFor.fieldId, value);
                commit(next);
                setTextFor(null);
              }}
            />
            </>
          );
        })()}
      </Sheet>
      <ReasonSheet
        visible={declineOpen}
        title="Decline to sign?"
        body={`${from} is told you declined, and the envelope stops for everyone.`}
        confirmLabel="Decline"
        placeholder="Reason (required)"
        busy={busy}
        error={declineError}
        onConfirm={(r) => void decline(r)}
        onClose={() => setDeclineOpen(false)}
      />
    </View>
  );
}

/** The field editor sheet's title (FIELD-PARITY-1 P3: a date is chosen, a choice is picked). */
export function sheetTitle(f: SigningField | null): string {
  if (f === null) return 'Enter text';
  if (f.field_type === 'SIGNER_NAME') return 'Enter your name';
  const kind = signerInputKind(f.field_type);
  if (kind === 'date') return 'Choose a date';
  if (kind === 'dropdown') return 'Choose an option';
  if (kind === 'multiline') return 'Enter text';
  return `Enter ${fieldLabel(f.field_type).toLowerCase()}`;
}

/** UAT SEC-04 — the access-code step (the web signer page's copy and behaviour). */
function AccessCodeStep({
  onSubmit,
  online,
}: {
  /** Resolves the message to show (wrong code, offline), or null when it went through. */
  readonly onSubmit: (code: string) => Promise<string | null>;
  readonly online: boolean;
}) {
  const t = useTheme();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  return (
    <ScrollView
      contentContainerStyle={[styles.end, { backgroundColor: t.color.screen }]}
      keyboardShouldPersistTaps="handled"
      testID="signing-accesscode"
    >
      <Text
        accessibilityRole="header"
        style={[styles.endTitle, { color: t.color.text, fontFamily: t.font.family }]}
      >
        {ACCESS_CODE_COPY.title}
      </Text>
      <Text style={[styles.endBody, { color: t.color.textSecondary, fontFamily: t.font.family }]}>
        {ACCESS_CODE_COPY.body}
      </Text>
      <TextField
        label="Access code"
        value={code}
        onChangeText={setCode}
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="off"
        secureTextEntry={false}
      />
      {message ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          style={{ color: t.color.destructive, fontSize: 14 }}
        >
          {message}
        </Text>
      ) : null}
      <Button
        title="Continue"
        busy={busy}
        disabled={code.trim().length === 0 || busy || !online}
        onPress={() => {
          setBusy(true);
          void onSubmit(code).then((m) => {
            setMessage(m);
            setBusy(false);
          });
        }}
      />
    </ScrollView>
  );
}

function StepMessage({ text }: { readonly text: string | null }) {
  const t = useTheme();
  if (!text) return null;
  return (
    <Text
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      style={{ color: t.color.textSecondary, fontSize: 14, textAlign: 'center' }}
    >
      {text}
    </Text>
  );
}

/**
 * UAT SEC-04 follow-up — the SMS code step (the web signer page's copy and behaviour).
 * SIGN-FREE-PARITY-1 S3 — the same step for a code sent to the signer's email. The server's
 * status names the code still due (SMS before email); a signer asked for both enters both.
 */
function SmsCodeStep({
  loadStatus,
  send,
  verify,
  onVerified,
  onLocked,
  online,
}: {
  readonly loadStatus: () => Promise<SignerCodeState>;
  readonly send: (method: SignerCodeMethod) => Promise<SmsOutcome>;
  readonly verify: (method: SignerCodeMethod, code: string) => Promise<SmsOutcome>;
  readonly onVerified: () => void;
  readonly onLocked: () => void;
  readonly online: boolean;
}) {
  const t = useTheme();
  const [method, setMethod] = useState<SignerCodeMethod | null>(null);
  const [destination, setDestination] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const show = (s: SignerCodeState) => {
    setMethod(s.method);
    setDestination(s.destination);
  };
  // Returns true when every required code is verified.
  const load = async (): Promise<boolean> => {
    try {
      const s = await loadStatus();
      if (s.verified) return true;
      show(s);
    } catch {
      setMethod((m) => m ?? 'SMS_OTP');
    }
    return false;
  };
  useEffect(() => {
    let live = true;
    loadStatus().then(
      (s) => {
        if (live) show(s);
      },
      () => {
        if (live) setMethod((m) => m ?? 'SMS_OTP');
      },
    );
    return () => {
      live = false;
    };
    // Read once when the step opens (the caller passes a new function each render).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (method === null) {
    return <View style={[styles.end, { backgroundColor: t.color.screen }]} testID="signing-smscode" />;
  }
  const copy = SIGNER_STEP_COPY[method];
  const run = async (fn: () => Promise<SmsOutcome>, verifying: boolean) => {
    setBusy(true);
    setMessage(null);
    const r = await fn();
    if (r.kind === 'verified' && verifying && method === 'SMS_OTP' && !(await load())) {
      // The email code is next.
      setSent(false);
      setCode('');
      setBusy(false);
      return;
    }
    setBusy(false);
    if (r.kind === 'verified') onVerified();
    else if (r.kind === 'locked') onLocked();
    else if (r.kind === 'sent') {
      setSent(true);
      if (r.phone !== null) setDestination(r.phone);
    } else setMessage(r.text);
  };
  return (
    <ScrollView
      contentContainerStyle={[styles.end, { backgroundColor: t.color.screen }]}
      keyboardShouldPersistTaps="handled"
      testID={method === 'EMAIL_OTP' ? 'signing-emailcode' : 'signing-smscode'}
    >
      <Text
        accessibilityRole="header"
        style={[styles.endTitle, { color: t.color.text, fontFamily: t.font.family }]}
      >
        {copy.title}
      </Text>
      <Text style={[styles.endBody, { color: t.color.textSecondary, fontFamily: t.font.family }]}>
        {sent ? copy.sentBody(destination) : copy.body(destination)}
      </Text>
      {sent ? (
        <TextField
          label={copy.codeLabel}
          value={code}
          onChangeText={setCode}
          keyboardType="number-pad"
          autoComplete={method === 'EMAIL_OTP' ? 'one-time-code' : 'sms-otp'}
          textContentType="oneTimeCode"
        />
      ) : null}
      <StepMessage text={message} />
      {sent ? (
        <>
          <Button
            title={copy.continueLabel}
            busy={busy}
            disabled={code.trim().length === 0 || busy || !online}
            onPress={() => void run(() => verify(method, code), true)}
          />
          <Button
            title={copy.resendLabel}
            variant="secondary"
            disabled={busy || !online}
            onPress={() => void run(() => send(method), false)}
          />
        </>
      ) : (
        <Button
          title={copy.sendLabel}
          busy={busy}
          disabled={busy || !online}
          onPress={() => void run(() => send(method), false)}
        />
      )}
    </ScrollView>
  );
}

/**
 * UAT SEC-04 follow-up — the identity check step. The partner's check opens in the browser;
 * Continue reads the result (the web signer page's copy and behaviour).
 */
function IdentityStep({
  start,
  status,
  onVerified,
  onLocked,
  onError,
  online,
}: {
  readonly start: () => Promise<IdentityOutcome>;
  readonly status: () => Promise<IdentityOutcome>;
  readonly onVerified: () => void;
  readonly onLocked: () => void;
  readonly onError: (e: unknown) => void;
  readonly online: boolean;
}) {
  const t = useTheme();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const run = async (fn: () => Promise<IdentityOutcome>) => {
    setBusy(true);
    setMessage(null);
    try {
      const r = await fn();
      if (r.kind === 'verified') onVerified();
      else if (r.kind === 'locked') onLocked();
      else if (r.kind === 'open') {
        setMessage(IDENTITY_COPY.inBrowser);
        await WebBrowser.openBrowserAsync(r.url).catch(() => undefined);
      } else setMessage(r.text);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <ScrollView
      contentContainerStyle={[styles.end, { backgroundColor: t.color.screen }]}
      testID="signing-identity"
    >
      <Text style={{ color: t.color.textSecondary, fontSize: 13, textAlign: 'center' }}>
        {IDENTITY_COPY.eyebrow}
      </Text>
      <Text
        accessibilityRole="header"
        style={[styles.endTitle, { color: t.color.text, fontFamily: t.font.family }]}
      >
        {IDENTITY_COPY.title}
      </Text>
      <Text style={[styles.endBody, { color: t.color.textSecondary, fontFamily: t.font.family }]}>
        {IDENTITY_COPY.body}
      </Text>
      <StepMessage text={message} />
      <Button
        title="Verify my identity"
        busy={busy}
        disabled={busy || !online}
        onPress={() => void run(start)}
      />
      <Button
        title="Continue"
        variant="secondary"
        disabled={busy || !online}
        onPress={() => void run(status)}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  end: { flex: 1, padding: 24, gap: 14, justifyContent: 'center' },
  endTitle: { fontSize: 24, fontWeight: '700', textAlign: 'center' },
  endBody: { fontSize: 16, lineHeight: 23, textAlign: 'center' },
  signedMark: {
    width: 76,
    height: 76,
    borderRadius: 38,
    alignSelf: 'center',
    alignItems: 'center',
    justifyContent: 'center',
  },
  consent: { padding: 16, gap: 16 },
  quote: { padding: 14, gap: 10 },
  pages: { paddingVertical: 12, gap: 12, alignItems: 'center' },
  loadingPage: { height: 320, alignItems: 'center', justifyContent: 'center', alignSelf: 'center' },
  field: {
    position: 'absolute',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 3,
    overflow: 'visible',
  },
  current: {
    shadowColor: '#022AC0',
    shadowOpacity: 0.35,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 0 },
    elevation: 3,
    borderWidth: 3,
    borderColor: 'rgba(2,42,192,0.35)',
  },
  fieldImage: { width: '100%', height: '100%' },
  bar: { paddingHorizontal: 16, paddingTop: 10, gap: 6 },
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  barRow: { flexDirection: 'row', alignItems: 'center', gap: 16 },
  offline: { padding: 12 },
  offer: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    justifyContent: 'center',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
});

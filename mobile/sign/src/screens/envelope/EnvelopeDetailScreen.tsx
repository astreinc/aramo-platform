// Envelope detail — SENDER view (handoff §4.3; directive §5, §7 C-1, C-14; M-A3 §6, §7).
// Status, progress, routing (PARALLEL / SEQUENTIAL with the current signer), the 7-day
// signing link and the envelope expiry as two separate facts, Recipients / Documents /
// Activity, and the state-gated actions: Remind (Idempotency-Key, 429 retry time),
// Void (reason + If-Match; 412 refreshes), View certificate, Continue editing.
// M-A5 (sender view only): copy recipients are listed apart under "Receives a copy" with
// their timing; in-person signers carry an "In person" badge; and an in-person signer
// whose turn it is can be hosted on this device (Start in-person signing -> the locked
// HostedSigning screen), when FEATURES.hostedSigning and the server's
// features.in_person_signing allow it.
import { useFocusEffect } from '@react-navigation/native';
import { AUTO_REMINDER_COPY, CORRECTION_ENDED_COPY, CORRECTION_HEARTBEAT_SECONDS, END_CORRECTION_COPY, ENVELOPE_DELETE_COPY, PURGE_COPY, autoReminderStatusLine, canSetAutoReminders, eventLabel as sharedEventLabel, deleteBlockMessage, deleteBlockReason, envelopeStatusDisplay, mayEndCorrection, senderActionsOf, type PurgeLevel } from '@aramo/sign-client';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { isApiError } from '../../api/errors';
import { refusalMessage } from '../../api/refusalMessages';
import { useServices } from '../../app/ServicesContext';
import { OfflineBanner } from '../../components/Banner';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { ListRow, RowTile } from '../../components/ListRow';
import { StatusPill, isPillStatus } from '../../components/StatusPill';
import { useToast } from '../../components/Toast';
import { FEATURES } from '../../config/features';
import { startHosted } from '../../features/hosted/startHosted';
import { createDocumentBytesStore } from '../../features/send/documentBytes';
import { createSenderApi } from '../../features/send/senderApi';
import { startSelfSign } from '../../features/send/selfSign';
import { endCorrection } from '../../features/correct/correctApi';
import { forgetLocalDrafts } from '../../features/send/localDrafts';
import { dateTime, shortDate } from '../../features/inbox/agreementsModel';
import {
  actionsFor,
  copiesOf,
  copyTimingLine,
  createReminder,
  isReminderStale,
  hostableSigners,
  headerLine,
  nextReminderAt,
  orderedRecipients,
  progressOf,
  recipientStateLine,
  remindableSigners,
  remindLabel,
  reminderRefusalCopy,
  removedRecipients,
  deleteDraftEnvelope,
  setAutoReminders,
  voidEnvelope,
} from '../../features/inbox/envelopeActions';
import {
  OFFLINE_ACTION_REASON,
  putDetail,
  signKeys,
  useEnvelopeDetail,
  useEnvelopeEvents,
  useOnline,
  useRecheckOnline,
  useSenderContext,
} from '../../features/inbox/queries';
import { PurgeBanner, PurgeSheet } from '../../features/inbox/PurgeControls';
import { cancelEnvelopePurge, moveSentToDeleted, purgeOf, queueEnvelopePurge, restoreSentEnvelope } from '../../features/inbox/sentDeleted';
import { confirmMoveToDeleted } from '../../features/inbox/SwipeActions';
import { OPEN_STATUSES, type DetailRecipient, type LedgerEvent } from '../../features/inbox/types';
import { recipientCheckNotes } from '../../features/send/recipientRoles';
import { EmptyState, ProgressBar, ReasonSheet, Segments } from '../../features/inbox/ui';
import { MoveToFolderSheet } from '../../features/folders/FolderSheets';
import type { FolderTarget } from '../../features/folders/foldersApi';
import { sentShareTarget } from '../../features/share/shareCompleted';
import { useSaveCopy, useShare } from '../../features/share/useShare';
import { SaveToCloudButton } from '../../features/cloud/CloudStorageViews';
import { SharePointFiledLine } from '../../features/cloud/SharePointFiledLine';
import type { EnvelopeDetailTab, RootStackParamList } from '../../navigation/types';
import { recipientColor, useTheme } from '../../theme';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

type Props = NativeStackScreenProps<RootStackParamList, 'EnvelopeDetail'>;

const TABS: readonly { key: EnvelopeDetailTab; label: string }[] = [
  { key: 'recipients', label: 'Recipients' },
  { key: 'documents', label: 'Documents' },
  { key: 'activity', label: 'Activity' },
];

function initialsOf(name: string): string {
  const p = name.split(/\s+/).filter(Boolean);
  return ((p[0]?.[0] ?? '') + (p[1]?.[0] ?? '')).toUpperCase() || '?';
}

// Activity wording — ONE list shared with the web (@aramo/sign-client, UAT Ap-493).
export function eventLabel(e: LedgerEvent): string {
  return sharedEventLabel(e.event_type, e.detail);
}

export function eventTone(type: string): 'success' | 'destructive' | 'amber' | 'accent' {
  if (/SIGNED|COMPLETED/.test(type)) return 'success';
  if (/DECLINED|VOIDED/.test(type)) return 'destructive';
  if (/EXPIRED/.test(type)) return 'amber';
  return 'accent';
}

export function EnvelopeDetailScreen({ route, navigation }: Props) {
  // UAT AND (bottom spacing) — keep the last actions above Android's navigation bar.
  const insets = useSafeAreaInsets();
  const { envelopeId, initialTab } = route.params;
  const t = useTheme();
  const toast = useToast();
  const qc = useQueryClient();
  const services = useServices();
  const { workspace } = services;
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [trashBusy, setTrashBusy] = useState(false);
  const [purgeOpen, setPurgeOpen] = useState(false);
  const [purgeBusy, setPurgeBusy] = useState(false);
  const [purgeError, setPurgeError] = useState<string | null>(null);
  // SIGN-FREE-PARITY-1 S7 — "Move to folder" (the user's own folders).
  const [moving, setMoving] = useState<FolderTarget | null>(null);
  const online = useOnline();
  const recheckOnline = useRecheckOnline();
  const ctx = useSenderContext();
  const q = useEnvelopeDetail(envelopeId);
  const [tab, setTab] = useState<EnvelopeDetailTab>(initialTab ?? 'recipients');
  const events = useEnvelopeEvents(envelopeId, tab === 'activity');
  const [reminded, setReminded] = useState(false);
  const [remindBusy, setRemindBusy] = useState(false);
  const [remindNote, setRemindNote] = useState<string | null>(null);
  const reminder = useRef<ReturnType<typeof createReminder> | null>(null);
  const [voidOpen, setVoidOpen] = useState(false);
  const [voidBusy, setVoidBusy] = useState(false);
  const [voidError, setVoidError] = useState<string | null>(null);
  const [autoBusy, setAutoBusy] = useState(false);
  const [endBusy, setEndBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [hostBusy, setHostBusy] = useState<string | null>(null);
  const [selfBusy, setSelfBusy] = useState(false);
  const [selfNote, setSelfNote] = useState<string | null>(null);
  const [hostNote, setHostNote] = useState<string | null>(null);
  const sharer = useShare();
  const saver = useSaveCopy();

  // A later navigation here with another tab (e.g. a notification) selects it.
  const [seenTab, setSeenTab] = useState(initialTab);
  if (initialTab !== seenTab) {
    setSeenTab(initialTab);
    if (initialTab) setTab(initialTab);
  }

  // The envelope may change elsewhere (voided on web, signed): re-read on focus.
  const refetchDetail = q.refetch;
  useFocusEffect(
    useCallback(() => {
      void refetchDetail();
    }, [refetchDetail]),
  );

  const data = q.data;
  const detail = data?.detail;

  useEffect(() => {
    navigation.setOptions({ title: '' });
  }, [navigation]);
  // SIGN-CORRECT-1 A3-4 — while a pause is shown, read the envelope again every tick so the
  // "until" time stays current and the notice goes away when the pause ends.
  const pauseShown = detail?.correction != null;
  useEffect(() => {
    if (!pauseShown) return undefined;
    const t = setInterval(() => void refetchDetail(), CORRECTION_HEARTBEAT_SECONDS * 1000);
    return () => clearInterval(t);
  }, [pauseShown, refetchDetail]);

  if (!detail) {
    return (
      <View style={[styles.center, { backgroundColor: t.color.screen }]}>
        {q.isError ? (
          <EmptyState
            title="Couldn’t load this envelope"
            body={isApiError(q.error) ? refusalMessage(q.error) : 'Pull down to try again.'}
          />
        ) : (
          <ActivityIndicator color={t.color.accent} />
        )}
      </View>
    );
  }

  // C3 — the server's `actions` decide every button below (envelopeActions.actionsFor).
  const actions = actionsFor(detail);
  const serverActions = senderActionsOf(detail);
  // WEB-DELETED-1 A2 (UAT DEL-05 / DEL-09, app = web) — why Delete is not offered (the shared rule).
  const deleteBlock = deleteBlockReason(detail, serverActions);
  const shareTarget = sentShareTarget(detail.id, detail.subject, detail.status);
  const progress = progressOf(detail);
  // LIST-STATUS-1 L-6a (completes SIGN-CORRECT-1 A2 on the app) — the shared page status: Correcting
  // while someone is correcting, and who / until when, for every viewer.
  const statusDisplay = envelopeStatusDisplay(detail, (iso) =>
    new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
  );
  const remindable = remindableSigners(detail);
  const coolingUntil = remindable.length === 0 ? nextReminderAt(detail) : null;
  const signers = orderedRecipients(detail);
  const copies = copiesOf(detail);
  // SIGN-CORRECT-1 — people removed after send stay visible, marked as removed.
  const removed = removedRecipients(detail);
  const hostable = hostableSigners(detail, FEATURES.hostedSigning);
  const isOpen = OPEN_STATUSES.has(detail.status);
  const offlineReason = online ? null : OFFLINE_ACTION_REASON;
  // SIGN-FREE-PARITY-1 S4 — automatic reminders: the one status line (@aramo/sign-client), and the
  // switch for whoever may void (the same authority the server checks on PATCH …/reminders).
  const auto = isOpen && detail.auto_reminders && canSetAutoReminders(detail) ? detail.auto_reminders : null;
  const autoLine = autoReminderStatusLine(auto, (iso) => dateTime(iso));

  async function refresh(): Promise<void> {
    setRefreshing(true);
    await Promise.allSettled([recheckOnline(), q.refetch(), events.refetch()]);
    setRefreshing(false);
  }

  async function remind(): Promise<void> {
    // One Idempotency-Key per user intent; a retry of the same intent reuses it.
    const signerId = remindable.length === 1 ? remindable[0]?.id : undefined;
    reminder.current ??= createReminder(workspace, envelopeId, signerId);
    setRemindBusy(true);
    setRemindNote(null);
    try {
      const value = await reminder.current.send();
      putDetail(qc, value);
      reminder.current = null;
      setReminded(true);
      toast.show('Reminder sent');
      void qc.invalidateQueries({ queryKey: signKeys.events(envelopeId) });
    } catch (e) {
      if (isApiError(e) && !e.isNetwork) reminder.current = null;
      if (isApiError(e) && isReminderStale(e)) {
        // UAT SND-23 — changed elsewhere (e.g. voided on the web): like a 412 on Void,
        // say so and show the latest version; the Remind action follows the new state.
        toast.show(reminderRefusalCopy(e));
        void qc.invalidateQueries({ queryKey: signKeys.senderList });
        void qc.invalidateQueries({ queryKey: signKeys.events(envelopeId) });
        await q.refetch();
        return;
      }
      setRemindNote(
        isApiError(e)
          ? reminderRefusalCopy(e)
          : refusalMessage({ reason: 'unknown', code: 'unknown' }),
      );
    } finally {
      setRemindBusy(false);
    }
  }

  // M-A12 W1-A.4 — "Sign now": a SELF session when the server says the caller is a bound
  // recipient who can sign (`can_self_sign_now`). The route gets only the vault handle.
  async function signNow(): Promise<void> {
    setSelfBusy(true);
    setSelfNote(null);
    const r = await startSelfSign(createSenderApi(workspace), envelopeId, null);
    setSelfBusy(false);
    if (r.kind === 'refused') {
      setSelfNote(r.message);
      void q.refetch();
      return;
    }
    navigation.navigate('GuestSigning', { handle: r.handle, mode: 'sign', origin: 'self', envelopeId });
  }

  // Start a hosted session; the token goes to the vault, the route gets only a handle.
  async function host(signerId: string, signerName: string): Promise<void> {
    setHostBusy(signerId);
    setHostNote(null);
    const r = await startHosted(createSenderApi(workspace), envelopeId, signerId);
    setHostBusy(null);
    if (r.kind === 'refused') {
      setHostNote(r.message);
      void q.refetch();
      return;
    }
    navigation.navigate('HostedSigning', {
      handle: r.handle,
      signerName,
      envelopeId,
      expiresAt: r.expiresAt,
    });
  }

  async function toggleAutoReminders(enabled: boolean): Promise<void> {
    if (!data) return;
    setAutoBusy(true);
    const r = await setAutoReminders(workspace, data, enabled);
    setAutoBusy(false);
    if (r.kind === 'saved') {
      putDetail(qc, r.value);
      toast.show(enabled ? AUTO_REMINDER_COPY.turned_on : AUTO_REMINDER_COPY.turned_off);
    } else if (r.kind === 'stale') {
      toast.show(refusalMessage({ reason: 'revision_mismatch', code: 'revision_mismatch' }));
      await q.refetch();
    } else toast.show(r.message);
  }

  // SIGN-CORRECT-1 A2 D-3 (UAT 2026-12-12, app = web) — a Sign admin / owner ends someone's
  // correction pause; the page shows the envelope the server returns.
  async function doEndCorrection(): Promise<void> {
    setEndBusy(true);
    const r = await endCorrection(workspace, envelopeId);
    setEndBusy(false);
    if (r.kind === 'ended') {
      putDetail(qc, r.value);
      toast.show(CORRECTION_ENDED_COPY);
      void qc.invalidateQueries({ queryKey: signKeys.events(envelopeId) });
      void qc.invalidateQueries({ queryKey: signKeys.senderList });
    } else {
      toast.show(r.message);
      await q.refetch();
    }
  }

  async function doVoid(reason: string): Promise<void> {
    if (!data) return;
    setVoidBusy(true);
    setVoidError(null);
    const r = await voidEnvelope(workspace, data, reason);
    setVoidBusy(false);
    if (r.kind === 'voided') {
      putDetail(qc, r.value);
      setVoidOpen(false);
      toast.show('Envelope voided');
      void qc.invalidateQueries({ queryKey: signKeys.senderList });
      void qc.invalidateQueries({ queryKey: signKeys.events(envelopeId) });
    } else if (r.kind === 'stale') {
      // 412: never resubmit against a stale envelope — refresh and show its state now.
      setVoidOpen(false);
      toast.show(refusalMessage({ reason: 'revision_mismatch', code: 'revision_mismatch' }));
      await q.refetch();
    } else setVoidError(r.message);
  }

  // Delete draft (D-W6-3): confirm, delete with the last-read ETag, then drop the
  // on-device copy. A 412 refreshes (never resubmits) like Void.
  function confirmDelete(): void {
    Alert.alert('Delete this draft?', 'Its documents, recipients and fields are removed. This can’t be undone.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => void doDelete() },
    ]);
  }

  async function doDelete(): Promise<void> {
    if (!data) return;
    setDeleteBusy(true);
    const r = await deleteDraftEnvelope(workspace, data);
    setDeleteBusy(false);
    if (r.kind === 'deleted') {
      await forgetLocalDrafts(services.drafts, createDocumentBytesStore(services.store), {
        envelopeId,
      }).catch(() => 0);
      toast.show('Draft deleted');
      void qc.invalidateQueries({ queryKey: signKeys.senderList });
      void qc.invalidateQueries({ queryKey: signKeys.localDrafts });
      navigation.goBack();
    } else if (r.kind === 'stale') {
      toast.show(refusalMessage({ reason: 'revision_mismatch', code: 'revision_mismatch' }));
      await q.refetch();
    } else toast.show(r.message);
  }

  // APP-DELETED-1 (UAT DEL-09) — a finished envelope to the Deleted folder, or back from it.
  // Shown only when the server's actions allow; a refusal shows the reason and refreshes.
  async function doTrashOrRestore(kind: 'trash' | 'restore'): Promise<void> {
    setTrashBusy(true);
    const r = kind === 'trash' ? await moveSentToDeleted(workspace, envelopeId) : await restoreSentEnvelope(workspace, envelopeId);
    setTrashBusy(false);
    toast.show(r.message);
    void qc.invalidateQueries({ queryKey: signKeys.senderList });
    if (r.kind === 'done' && kind === 'trash') {
      navigation.goBack();
      return;
    }
    await q.refetch();
  }

  // APP-DELETED-1 A2 (UAT DEL-10) — queue or cancel a purge; the result is { purge }, so the
  // screen re-reads the envelope (never replaces it with the result).
  async function doQueuePurge(level: PurgeLevel): Promise<void> {
    setPurgeBusy(true);
    setPurgeError(null);
    const r = await queueEnvelopePurge(workspace, envelopeId, level);
    setPurgeBusy(false);
    if (r.kind === 'refused') {
      setPurgeError(r.message);
      return;
    }
    setPurgeOpen(false);
    toast.show(r.message);
    void qc.invalidateQueries({ queryKey: signKeys.senderList });
    void qc.invalidateQueries({ queryKey: signKeys.events(envelopeId) });
    await q.refetch();
  }

  async function doCancelPurge(): Promise<void> {
    setPurgeBusy(true);
    const r = await cancelEnvelopePurge(workspace, envelopeId);
    setPurgeBusy(false);
    toast.show(r.message);
    void qc.invalidateQueries({ queryKey: signKeys.events(envelopeId) });
    await q.refetch();
  }

  const toneColor = (tone: string) =>
    tone === 'success'
      ? t.color.success
      : tone === 'destructive'
        ? t.color.destructive
        : tone === 'amber'
          ? '#B45309'
          : tone === 'accent'
            ? t.color.accent
            : t.color.textSecondary;

  function recipientRow(r: DetailRecipient, i: number) {
    const line = recipientStateLine(r, shortDate);
    const you = ctx.data?.user.email && r.email !== null && r.email.toLowerCase() === ctx.data.user.email.toLowerCase();
    const isCurrent = detail?.routing_mode === 'SEQUENTIAL' && detail.next_signer_id === r.id;
    const inPerson = r.recipient_kind === 'IN_PERSON_SIGNER';
    return (
      <View
        key={r.id}
        style={[
          styles.recipient,
          {
            borderBottomColor: t.color.separator,
            borderBottomWidth: i === signers.length - 1 ? 0 : t.size.separatorWidth,
          },
        ]}
        accessible
        accessibilityLabel={`${r.name}${you ? ', you' : ''}${inPerson ? ', in person' : ''}${r.email ? `, ${r.email}` : ''}${recipientCheckNotes(r).replaceAll(' · ', ', ')}, ${line.text}${isCurrent ? ', signing now' : ''}`}
      >
        <View style={[styles.avatar, { backgroundColor: recipientColor(i) }]}>
          <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 13 }}>
            {initialsOf(r.name)}
          </Text>
        </View>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={{ color: t.color.text, fontSize: 16, fontWeight: '500' }}>
            {detail?.routing_mode === 'SEQUENTIAL' && r.signing_order !== null
              ? `${r.signing_order}. `
              : ''}
            {r.name}
            {you ? ' (you)' : ''}
          </Text>
          {inPerson ? (
            <View style={[styles.badge, { backgroundColor: t.color.tint }]} testID={`in-person-${r.id}`}>
              <Text style={{ color: t.color.onTint, fontSize: 12, fontWeight: '600' }}>In person</Text>
            </View>
          ) : null}
          {r.email ? (
            <Text style={{ color: t.color.textSecondary, fontSize: 13 }}>{r.email}</Text>
          ) : null}
          {recipientCheckNotes(r) !== '' ? (
            <Text style={{ color: t.color.textSecondary, fontSize: 13 }} testID={`checks-${r.id}`}>
              {recipientCheckNotes(r).slice(3).replace(/^./, (c) => c.toUpperCase())}
            </Text>
          ) : null}
          <Text style={{ color: toneColor(line.tone), fontSize: 13 }}>
            {line.text}
            {isCurrent ? ' · signing now' : ''}
          </Text>
          {r.decline_reason ? (
            <Text
              style={{ color: t.color.textSecondary, fontStyle: 'italic', fontSize: 13 }}
            >{`“${r.decline_reason}”`}</Text>
          ) : null}
        </View>
      </View>
    );
  }

  const currentSigner =
    detail.routing_mode === 'SEQUENTIAL'
      ? detail.recipients.find((r) => r.id === detail.next_signer_id)
      : undefined;

  return (
    <View style={{ flex: 1, backgroundColor: t.color.screen }}>
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: 40 + insets.bottom }]}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void refresh()}
            tintColor={t.color.accent}
          />
        }
      >
        {!online ? <OfflineBanner /> : null}
        <View style={{ gap: 6 }}>
          {isPillStatus(statusDisplay.status) ? <StatusPill status={statusDisplay.status} /> : null}
          <Text
            accessibilityRole="header"
            style={{ color: t.color.text, fontFamily: t.font.family, ...t.type.detailTitle }}
          >
            {detail.subject}
          </Text>
          <Text style={{ color: t.color.textSecondary, fontSize: 14 }}>
            {headerLine(detail, shortDate)}
          </Text>
          {statusDisplay.correctionNotice !== null ? (
            <Text
              testID="correction-paused"
              accessibilityRole="text"
              style={{ color: t.color.textSecondary, fontSize: 14 }}
            >
              {statusDisplay.correctionNotice}
            </Text>
          ) : null}
          {mayEndCorrection(detail.correction, ctx.data?.permissions.manage_all) ? (
            <Button
              testID="correction-end"
              title={END_CORRECTION_COPY}
              variant="secondary"
              busy={endBusy}
              disabled={!online}
              onPress={() => void doEndCorrection()}
            />
          ) : null}
        </View>

        {detail.status !== 'DRAFT' ? (
          <Card style={styles.card}>
            <Text
              style={{ color: t.color.text, fontSize: 15, fontWeight: '600' }}
            >{`${progress.signed} of ${progress.total} signed`}</Text>
            <ProgressBar
              fraction={progress.total ? progress.signed / progress.total : 0}
              color={
                progress.tone === 'success'
                  ? t.color.success
                  : progress.tone === 'destructive'
                    ? t.color.destructive
                    : t.color.accent
              }
            />
            <Text style={{ color: t.color.textSecondary, fontSize: 13 }} testID="routing-line">
              {detail.routing_mode === 'SEQUENTIAL'
                ? currentSigner
                  ? `Signs in order · now signing: ${currentSigner.name}`
                  : 'Signs in order'
                : 'Everyone signs at the same time'}
            </Text>
            {isOpen ? (
              <View style={{ gap: 2 }} testID="expiry-lines">
                <Text style={{ color: t.color.textSecondary, fontSize: 13 }}>
                  {`Signing link valid for ${detail.signing_link_valid_days ?? 7} days`}
                </Text>
                {detail.envelope_expires_at ? (
                  <Text
                    style={{ color: t.color.textSecondary, fontSize: 13 }}
                  >{`Envelope expires ${shortDate(detail.envelope_expires_at)}`}</Text>
                ) : null}
              </View>
            ) : null}
          </Card>
        ) : null}

        {detail.message ? (
          <Card style={styles.card}>
            <Text style={{ color: t.color.textSecondary, fontSize: 13 }}>Message</Text>
            <Text style={{ color: t.color.text, fontSize: 15, lineHeight: 21 }}>
              {detail.message}
            </Text>
          </Card>
        ) : null}

        {serverActions.sign && (detail as { can_self_sign_now?: boolean }).can_self_sign_now === true ? (
          <Button
            testID="action-sign-now"
            title="Sign now"
            busy={selfBusy}
            disabled={!online || selfBusy}
            onPress={() => void signNow()}
          />
        ) : null}
        {selfNote ? (
          <Text accessibilityRole="alert" style={{ color: t.color.textSecondary, fontSize: 13 }} testID="self-note">
            {selfNote}
          </Text>
        ) : null}
        {hostable.map((r) => (
          <Button
            key={r.id}
            testID={`action-host-${r.id}`}
            title={hostable.length === 1 ? 'Start in-person signing' : `Start in-person signing · ${r.name}`}
            accessibilityHint={`${r.name} signs on this device. You’ll confirm it’s you to leave.`}
            busy={hostBusy === r.id}
            disabled={!online || hostBusy !== null}
            onPress={() => void host(r.id, r.name)}
          />
        ))}
        {hostNote ? (
          <Text accessibilityRole="alert" style={{ color: t.color.textSecondary, fontSize: 13 }} testID="host-note">
            {hostNote}
          </Text>
        ) : null}
        {actions.continueEditing ? (
          <Button
            testID="action-continue"
            title="Continue editing"
            onPress={() => navigation.navigate('SendFlow', { envelopeId })}
          />
        ) : null}
        {actions.deleteDraft ? (
          <Button
            testID="action-delete-draft"
            variant="destructive"
            title="Delete draft"
            busy={deleteBusy}
            disabled={!online}
            onPress={confirmDelete}
          />
        ) : null}
        {/* M-A13 #7: a completed envelope offers View signed copy and Download signed PDF
            (was "Save a copy"; UAT CMP-01 — the web's wording is "Download"). */}
        {shareTarget ? (
          <Button
            testID="action-view-signed"
            title="View signed copy"
            variant="secondary"
            disabled={!online}
            onPress={() => navigation.navigate('DocumentViewer', { envelopeId, kind: 'executed' })}
          />
        ) : null}
        {shareTarget ? (
          <Button
            testID="action-save"
            title="Download signed PDF"
            variant="secondary"
            busy={saver.busy}
            disabled={!online}
            onPress={() => saver.save(shareTarget)}
          />
        ) : null}
        {/* SIGN-FREE-PARITY-1 S6 — the signed copy to connected cloud storage (only while a
            provider is offered; the server applies the Download rule). */}
        {shareTarget ? <SaveToCloudButton envelopeId={detail.id} online={online} /> : null}
        {/* Org Microsoft SharePoint Phase 3 R-7 — "Filed in SharePoint · Open" (only when filed). */}
        {shareTarget ? <SharePointFiledLine envelopeId={detail.id} online={online} /> : null}
        {shareTarget ? (
          <Button
            testID="action-share"
            title="Share signed PDF"
            variant="secondary"
            busy={sharer.busy}
            disabled={!online}
            onPress={() => sharer.share(shareTarget)}
          />
        ) : null}
        {actions.viewCertificate ? (
          <Button
            testID="action-certificate"
            title="View certificate"
            disabled={!online}
            onPress={() =>
              navigation.navigate('DocumentViewer', { envelopeId, kind: 'certificate' })
            }
          />
        ) : null}
        <PurgeBanner purge={purgeOf(detail)} canCancel={actions.cancelPurge} busy={purgeBusy} online={online} onCancel={() => void doCancelPurge()} />
        {actions.restore ? (
          <Button
            testID="action-restore"
            title={ENVELOPE_DELETE_COPY.restore_confirm}
            variant="secondary"
            busy={trashBusy}
            disabled={!online}
            onPress={() => void doTrashOrRestore('restore')}
          />
        ) : null}
        {deleteBlock !== null ? (
          <Text testID="action-delete-blocked" style={{ color: t.color.textSecondary, fontSize: 14, textAlign: 'center', fontFamily: t.font.family }}>
            {deleteBlockMessage(deleteBlock, detail.source_application)}
          </Text>
        ) : null}
        {actions.moveToDeleted ? (
          <Button
            testID="action-move-to-deleted"
            title={ENVELOPE_DELETE_COPY.delete_confirm}
            variant="destructive"
            busy={trashBusy}
            disabled={!online}
            onPress={() => confirmMoveToDeleted(() => void doTrashOrRestore('trash'))}
          />
        ) : null}
        {actions.purge ? (
          <Button
            testID="action-purge"
            title={PURGE_COPY.open}
            variant="secondary"
            disabled={!online || purgeBusy}
            onPress={() => {
              setPurgeError(null);
              setPurgeOpen(true);
            }}
          />
        ) : null}
        <PurgeSheet
          visible={purgeOpen}
          busy={purgeBusy}
          error={purgeError}
          online={online}
          onQueue={(level) => void doQueuePurge(level)}
          onClose={() => setPurgeOpen(false)}
        />
        <Button
          testID="action-move-to-folder"
          title="Move to folder"
          variant="text"
          disabled={!online}
          onPress={() => setMoving({ kind: 'sender', id: detail.id, subject: detail.subject, folderId: detail.folder_id ?? null })}
        />

        <Segments items={TABS} value={tab} onChange={setTab} testIDPrefix="detail-tab" />

        {tab === 'recipients' ? (
          <Card>
            {signers.length ? (
              signers.map(recipientRow)
            ) : (
              <EmptyState title="No recipients yet" body="Add who needs to sign." />
            )}
          </Card>
        ) : null}
        {tab === 'recipients' && copies.length > 0 ? (
          <View style={{ gap: 8 }} testID="copy-group">
            <Text accessibilityRole="header" style={{ color: t.color.textSecondary, fontSize: 13, fontWeight: '600' }}>
              Receives a copy
            </Text>
            <Card>
              {copies.map((r, i) => (
                <View
                  key={r.id}
                  style={[
                    styles.recipient,
                    {
                      borderBottomColor: t.color.separator,
                      borderBottomWidth: i === copies.length - 1 ? 0 : t.size.separatorWidth,
                    },
                  ]}
                  accessible
                  accessibilityLabel={`${r.name}${r.email ? `, ${r.email}` : ''}, ${copyTimingLine(r)}`}
                >
                  <View style={[styles.avatar, { backgroundColor: t.color.textTertiary }]}>
                    <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 13 }}>
                      {initialsOf(r.name)}
                    </Text>
                  </View>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={{ color: t.color.text, fontSize: 16, fontWeight: '500' }}>{r.name}</Text>
                    {r.email ? (
                      <Text style={{ color: t.color.textSecondary, fontSize: 13 }}>{r.email}</Text>
                    ) : null}
                    <Text style={{ color: t.color.textSecondary, fontSize: 13 }}>{copyTimingLine(r)}</Text>
                  </View>
                </View>
              ))}
            </Card>
          </View>
        ) : null}

        {tab === 'recipients' && removed.length > 0 ? (
          <View style={{ gap: 8 }} testID="removed-group">
            <Text accessibilityRole="header" style={{ color: t.color.textSecondary, fontSize: 13, fontWeight: '600' }}>
              Removed
            </Text>
            <Card>
              {removed.map((r, i) => (
                <View
                  key={r.signer_id}
                  testID={`removed-${r.signer_id}`}
                  style={[
                    styles.recipient,
                    {
                      borderBottomColor: t.color.separator,
                      borderBottomWidth: i === removed.length - 1 ? 0 : t.size.separatorWidth,
                    },
                  ]}
                  accessible
                  accessibilityLabel={`${r.name}${r.email ? `, ${r.email}` : ''}, removed ${shortDate(r.removed_at)}`}
                >
                  <View style={[styles.avatar, { backgroundColor: t.color.textTertiary }]}>
                    <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 13 }}>{initialsOf(r.name)}</Text>
                  </View>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={{ color: t.color.textSecondary, fontSize: 16, fontWeight: '500', textDecorationLine: 'line-through' }}>{r.name}</Text>
                    {r.email ? <Text style={{ color: t.color.textSecondary, fontSize: 13 }}>{r.email}</Text> : null}
                    <Text style={{ color: t.color.textSecondary, fontSize: 13 }}>{`Removed ${shortDate(r.removed_at)}`}</Text>
                  </View>
                </View>
              ))}
            </Card>
          </View>
        ) : null}

        {tab === 'documents' ? (
          <Card>
            {detail.documents.length === 0 ? (
              <EmptyState title="No documents yet" body="Add a PDF to this envelope." />
            ) : null}
            {[...detail.documents]
              .sort((a, b) => a.ordinal - b.ordinal)
              .map((d, i, all) => (
                <ListRow
                  key={d.id}
                  title={d.title}
                  subtitle={
                    d.byte_size ? `${Math.max(1, Math.round(d.byte_size / 1024))} KB` : undefined
                  }
                  leading={<RowTile background={t.color.fill} color={t.color.textSecondary} />}
                  onPress={() =>
                    navigation.navigate('DocumentViewer', {
                      envelopeId,
                      documentId: d.id,
                      kind: detail.status === 'COMPLETED' ? 'executed' : 'source',
                    })
                  }
                  showSeparator={i < all.length - 1}
                />
              ))}
          </Card>
        ) : null}

        {tab === 'activity' ? (
          <Card style={styles.card}>
            {events.isPending ? <ActivityIndicator color={t.color.accent} /> : null}
            {(events.data ?? [])
              .slice()
              .reverse()
              .map((e) => (
                <View
                  key={e.id}
                  style={styles.event}
                  accessible
                  accessibilityLabel={`${eventLabel(e)}, ${e.actor}, ${dateTime(e.occurred_at)}`}
                >
                  <View
                    style={[
                      styles.eventDot,
                      { backgroundColor: toneColor(eventTone(e.event_type)) },
                    ]}
                  />
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: t.color.text, fontSize: 15 }}>{eventLabel(e)}</Text>
                    <Text
                      style={{ color: t.color.textSecondary, fontSize: 13 }}
                    >{`${e.actor} · ${dateTime(e.occurred_at)}`}</Text>
                  </View>
                </View>
              ))}
            {events.data && events.data.length === 0 ? (
              <Text style={{ color: t.color.textSecondary }}>No activity yet.</Text>
            ) : null}
          </Card>
        ) : null}

        {actions.remind || actions.void || actions.correct ? (
          <View style={{ gap: 10 }} testID="sender-actions">
            {actions.remind ? (
              <Button
                testID="action-remind"
                variant="secondary"
                title={
                  reminded
                    ? 'Reminder sent'
                    : remindable.length
                      ? remindLabel(remindable)
                      : 'Send reminder'
                }
                disabled={!online || reminded || remindable.length === 0}
                busy={remindBusy}
                accessibilityHint={offlineReason ?? undefined}
                onPress={() => void remind()}
              />
            ) : null}
            {/* UAT SND-14 — also right after a reminder: when the next one can go. */}
            {actions.remind && coolingUntil ? (
              <Text
                testID="remind-cooling"
                style={{ color: t.color.textSecondary, fontSize: 13 }}
              >{`You can send another reminder at ${dateTime(coolingUntil)}.`}</Text>
            ) : null}
            {remindNote ? (
              <Text
                accessibilityRole="alert"
                style={{ color: t.color.textSecondary, fontSize: 13 }}
                testID="remind-note"
              >
                {remindNote}
              </Text>
            ) : null}
            {auto && autoLine ? (
              <View style={{ gap: 6 }} testID="auto-reminders">
                <Text accessibilityRole="text" style={{ color: t.color.textSecondary, fontSize: 13 }}>
                  {autoLine}
                </Text>
                {actions.void ? (
                  <Button
                    testID="auto-reminders-toggle"
                    variant="secondary"
                    title={auto.enabled ? AUTO_REMINDER_COPY.turn_off : AUTO_REMINDER_COPY.turn_on}
                    disabled={!online}
                    busy={autoBusy}
                    accessibilityHint={offlineReason ?? undefined}
                    onPress={() => void toggleAutoReminders(!auto.enabled)}
                  />
                ) : null}
              </View>
            ) : null}
            {/* SIGN-CORRECT-1 — the server's actions.correct decides. */}
            {actions.correct ? (
              <Button
                testID="action-correct"
                variant="secondary"
                title="Correct recipients"
                disabled={!online}
                accessibilityHint={offlineReason ?? undefined}
                onPress={() => navigation.navigate('CorrectRecipients', { envelopeId })}
              />
            ) : null}
            {actions.void ? (
              <Button
                testID="action-void"
                variant="destructive"
                title="Void envelope"
                disabled={!online}
                onPress={() => setVoidOpen(true)}
              />
            ) : null}
            {offlineReason ? (
              <Text style={{ color: t.color.textSecondary, fontSize: 13 }}>{offlineReason}</Text>
            ) : null}
          </View>
        ) : null}
      </ScrollView>
      <ReasonSheet
        visible={voidOpen}
        title="Void this envelope?"
        body="Recipients can no longer open or sign it. They’re told it was voided. This can’t be undone."
        confirmLabel="Void envelope"
        placeholder="Reason (required)"
        busy={voidBusy}
        error={voidError}
        disabledReason={offlineReason}
        onConfirm={(r) => void doVoid(r)}
        onClose={() => setVoidOpen(false)}
      />
      <MoveToFolderSheet target={moving} onClose={() => setMoving(null)} />
    </View>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  content: { padding: 16, gap: 16, paddingBottom: 40 },
  card: { padding: 14, gap: 8 },
  recipient: { flexDirection: 'row', gap: 12, paddingHorizontal: 14, paddingVertical: 12 },
  avatar: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  event: { flexDirection: 'row', gap: 12, alignItems: 'flex-start', paddingVertical: 6 },
  eventDot: { width: 10, height: 10, borderRadius: 5, marginTop: 6 },
  badge: { alignSelf: 'flex-start', borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2 },
});

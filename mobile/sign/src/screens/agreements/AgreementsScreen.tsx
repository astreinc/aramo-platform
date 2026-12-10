// Agreements tab under the shared top bar (handoff §2A, §4.2, §4.10; M-A4 §1.2, §3).
// LIST-MODEL-1 (Directive v1.0 LOCKED 2026-12-10) LM-4 (§3.8) — one list read from the server
// (GET /v1/sign/sender/agreements: sent and received merged, filtered and paged by the ONE list
// model, as Sign web), plus the drafts saved on this phone. A search bar; the filter sheet with
// Views (incl. Deleted), Status, Quick views, Date and Sender; the active filters as chips under
// the search; the folder chips. The old status chip row and the end-of-list "Deleted" link are
// gone: Deleted is a view. Cached pages show offline ("Offline · showing saved data").
import { useFocusEffect, useNavigation, useRoute, type RouteProp } from '@react-navigation/native';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Path } from 'react-native-svg';

import {
  DATE_LABEL,
  LIST_EMPTY,
  QUICK_LABEL,
  VIEW_LABEL,
  activeFilterChips,
  matchesAgreementsQuery,
  type AgreementsQuery,
} from '@aramo/sign-client';
import { useQueryClient } from '@tanstack/react-query';

import { useServices } from '../../app/ServicesContext';
import { Banner, OfflineBanner } from '../../components/Banner';
import { useToast } from '../../components/Toast';
import { Card } from '../../components/Card';
import { TopBar } from '../../components/TopBar';
import { mergeAgreements, needsSignatureSummary, shortDate, type AgreementRow } from '../../features/inbox/agreementsModel';
import { queryFromRoute, rowsOfPages, useAgreements } from '../../features/inbox/agreementsList';
import { ActiveFilterChips } from '../../features/inbox/ActiveFilterChips';
import { DELETED_COPY, restoreInboxItem } from '../../features/inbox/deletedInbox';
import { restoreSentEnvelope } from '../../features/inbox/sentDeleted';
import type { InboxItem, SenderListItem } from '../../features/inbox/types';
import { AgreementRowItem } from '../../features/inbox/AgreementRowItem';
import { FilterSheet } from '../../features/inbox/FilterSheet';
import { SwipeActions } from '../../features/inbox/SwipeActions';
import { useRowActions } from '../../features/inbox/useRowActions';
import { allowanceChipText, allowanceModel, limitBanner } from '../../features/inbox/allowance';
import {
  useBillingAccount,
  useFolders,
  useInbox,
  useLocalDrafts,
  signKeys,
  useOnline,
  useRecheckOnline,
  useSenderContext,
} from '../../features/inbox/queries';
import { EmptyState } from '../../features/inbox/ui';
import { FolderChips } from '../../features/folders/FolderChips';
import { ManageFoldersSheet, MoveToFolderSheet } from '../../features/folders/FolderSheets';
import { chosenFolder, folderTargetFor, inFolder } from '../../features/folders/foldersModel';
import { DeletedInboxView } from './DeletedInboxScreen';
import type { FolderTarget } from '../../features/folders/foldersApi';
import { consumeSearchFocus } from '../../features/shell/searchFocus';
import { useFloatingBarSpace } from '../../navigation/FloatingTabBar';
import type { MainTabParamList } from '../../navigation/types';
import { useTheme } from '../../theme';

export function AgreementsScreen() {
  const t = useTheme();
  const ios = t.platform === 'ios';
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const route = useRoute<RouteProp<MainTabParamList, 'Agreements'>>();
  const online = useOnline();
  const recheckOnline = useRecheckOnline();
  const { workspace } = useServices();
  const qc = useQueryClient();
  const toast = useToast();
  const inbox = useInbox();
  const billing = useBillingAccount();
  const ctx = useSenderContext();
  const local = useLocalDrafts();
  // SIGN-FREE-PARITY-1 S7 — the user's own folders: a chip filter, management, Move to folder.
  const folders = useFolders();
  const [manageOpen, setManageOpen] = useState(false);
  const [moving, setMoving] = useState<FolderTarget | null>(null);
  // LM-4 — the list state is the shared model's query (the same parameters as web's URL).
  const [query, setQueryState] = useState<AgreementsQuery>(() => queryFromRoute(route.params));
  const [text, setText] = useState(query.q);
  const setQuery = useCallback((q: AgreementsQuery) => {
    setQueryState({ ...q, cursor: null });
    setText(q.q);
  }, []);
  // A navigation to Agreements with a list state (e.g. "Saved to Drafts", a Home card) selects it.
  const routeKey = JSON.stringify(route.params ?? null);
  const [seenRoute, setSeenRoute] = useState(routeKey);
  if (routeKey !== seenRoute) {
    setSeenRoute(routeKey);
    if (route.params) {
      const next = queryFromRoute(route.params);
      setQueryState(next);
      setText(next.q);
    }
  }
  // Search asks the server after a short pause.
  useEffect(() => {
    if (text === query.q) return undefined;
    const h = setTimeout(() => setQueryState((q) => ({ ...q, q: text, cursor: null })), 300);
    return () => clearTimeout(h);
  }, [text, query.q]);
  // A folder deleted elsewhere is no longer chosen: the list shows every folder again.
  const folder = chosenFolder(folders.data?.items, query.folder);
  const folderGone = folders.data !== undefined && query.folder !== null && folder === null;
  const effective = useMemo(() => (folderGone ? { ...query, folder: null } : query), [folderGone, query]);
  const list = useAgreements(effective);
  const [filterOpen, setFilterOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const searchRef = useRef<TextInput>(null);
  const barSpace = useFloatingBarSpace();
  const rowActions = useRowActions();
  const deletedView = effective.view === 'deleted';

  // Local drafts change outside the query cache (Send flow): re-read on focus; the list too
  // (signing a received item changes it without touching the sender lists).
  const refetchLocal = local.refetch;
  const refetchList = list.refetch;
  useFocusEffect(
    useCallback(() => {
      void refetchLocal();
      void refetchList();
      // The top bar's search pill on Home asked for the search field (searchFocus.ts).
      if (consumeSearchFocus()) setTimeout(() => searchRef.current?.focus(), 0);
    }, [refetchLocal, refetchList]),
  );

  const pages = list.data?.pages;
  // 403 — the caller may not read sent envelopes: the inbox alone, by the same shared rule.
  const forbidden = pages !== undefined && pages[0] === null;
  const serverRows = useMemo(() => rowsOfPages(pages), [pages]);
  const fallbackRows = useMemo(
    () => (forbidden ? inFolder(mergeAgreements(null, inbox.data ?? null), effective.folder).filter((r) => matchesAgreementsQuery(r, effective)) : []),
    [forbidden, inbox.data, effective],
  );
  // The drafts saved on this phone (never on the server) lead the list when the query allows them.
  const localRows = useMemo(
    () =>
      effective.folder === null && !deletedView && effective.sender === 'any'
        ? mergeAgreements(null, null, local.data ?? []).filter((r) => matchesAgreementsQuery(r, effective))
        : [],
    [local.data, effective, deletedView],
  );
  const visible = useMemo(() => [...localRows, ...(forbidden ? fallbackRows : serverRows)], [localRows, forbidden, fallbackRows, serverRows]);
  const senders = pages?.[0]?.senders ?? [];
  const showSender = ctx.data?.workspace === 'sign' && ctx.data.permissions.read_all === true;
  const senderName = senders.find((x) => x.id === effective.sender)?.name ?? null;
  const activeCount = activeFilterChips(effective, { senderName }).length;
  const filtered = effective.statuses.length > 0 || effective.quick !== null || effective.q.trim() !== '' || effective.sender !== 'any';

  const rows = useMemo(() => mergeAgreements(null, inbox.data ?? null), [inbox.data]);
  const needs = needsSignatureSummary(rows);
  const allowance = allowanceModel(billing.data ?? null);
  const banner = limitBanner(allowance);
  const loading = list.isPending && visible.length === 0;
  const failed = list.isError && visible.length === 0;

  async function refresh(): Promise<void> {
    setRefreshing(true);
    await Promise.allSettled([
      recheckOnline(),
      list.refetch(),
      inbox.refetch(),
      billing.refetch(),
      local.refetch(),
      ctx.refetch(),
      folders.refetch(),
    ]);
    setRefreshing(false);
  }

  // Deleted view (WEB-DELETED-1 groups, APP-DELETED-1 / M-A17 Restore): the server's rows.
  async function restoreReceived(item: InboxItem): Promise<void> {
    setBusyId(item.id);
    const outcome = await restoreInboxItem(workspace, item.id);
    setBusyId(null);
    toast.show(DELETED_COPY[outcome]);
    if (outcome !== 'failed') await Promise.all([qc.invalidateQueries({ queryKey: signKeys.inbox }), qc.invalidateQueries({ queryKey: signKeys.senderList })]);
  }
  async function restoreSent(item: SenderListItem): Promise<void> {
    setBusyId(item.id);
    const r = await restoreSentEnvelope(workspace, item.id);
    setBusyId(null);
    toast.show(r.message);
    await qc.invalidateQueries({ queryKey: signKeys.senderList });
  }

  function open(row: AgreementRow): void {
    if (row.kind === 'sent') navigation.navigate('EnvelopeDetail', { envelopeId: row.envelopeId });
    else if (row.kind === 'received')
      navigation.navigate('ReceivedEnvelope', { inboxItemId: row.inboxItemId });
    else navigation.navigate('SendFlow', { localDraftId: row.localDraftId });
  }

  const dotColor =
    allowance?.dot === 'month_reached'
      ? t.color.destructive
      : allowance?.dot === 'day_reached'
        ? '#B45309'
        : t.color.success;

  const header = (
    <View style={{ gap: 12, paddingBottom: 8 }}>
      <TopBar search={{ value: text, onChangeText: setText }} searchInputRef={searchRef} />
      <ActiveFilterChips query={effective} senderName={senderName} onChange={setQuery} />
      {allowance ? (
        <View
          style={[styles.pad, styles.chip]}
          accessible
          accessibilityLabel={allowanceChipText(allowance)}
          testID="allowance-chip"
        >
          <View style={[styles.dot, { backgroundColor: dotColor }]} />
          <Text style={{ color: t.color.textSecondary, fontSize: 13, fontFamily: t.font.family }}>
            {allowanceChipText(allowance)}
          </Text>
        </View>
      ) : null}
      {!online ? (
        <View style={styles.pad}>
          <OfflineBanner />
        </View>
      ) : null}
      {banner ? (
        <View style={styles.pad} testID="limit-banner">
          <Banner title={banner.title} body={banner.body} />
        </View>
      ) : null}
      {needs.count > 0 && effective.quick !== 'action_required' && !deletedView && needs.newest ? (
        <View style={styles.pad}>
          <View
            testID="needs-card"
            style={[styles.needsCard, { backgroundColor: ios ? t.color.accent : t.color.tint }]}
          >
            <Text
              style={{
                color: ios ? t.color.white : t.color.onTint,
                fontSize: 15,
                fontWeight: '600',
              }}
            >
              {needs.count === 1
                ? '1 agreement needs your signature'
                : `${needs.count} agreements need your signature`}
            </Text>
            <Text
              numberOfLines={2}
              style={{
                color: ios ? t.color.white : t.color.onTint,
                fontSize: 17,
                fontWeight: '600',
              }}
            >
              {needs.newest.subject}
            </Text>
            <Text style={{ color: ios ? 'rgba(255,255,255,0.8)' : t.color.onTint, fontSize: 13 }}>
              {`From ${needs.newest.item.from ?? 'the sender'} · sent ${shortDate(needs.newest.item.sent_at)}`}
            </Text>
            <Pressable
              testID="needs-card-sign"
              onPress={() =>
                navigation.navigate('Signing', { envelopeId: needs.newest?.inboxItemId ?? '' })
              }
              disabled={!online}
              accessibilityRole="button"
              accessibilityLabel="Review and sign"
              accessibilityHint={online ? undefined : 'You’re offline'}
              accessibilityState={{ disabled: !online }}
              style={[
                styles.needsButton,
                {
                  backgroundColor: ios ? t.color.white : t.color.accent,
                  borderRadius: t.button.primary.radius,
                  minHeight: t.size.minTouch,
                  opacity: online ? 1 : 0.42,
                },
              ]}
            >
              <Text
                style={{
                  color: ios ? t.color.accent : t.color.white,
                  fontWeight: '600',
                  fontSize: 16,
                }}
              >
                Review and sign
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}
      {folders.data ? (
        <FolderChips
          folders={folders.data.items}
          value={folder?.id ?? null}
          onChange={(id) => setQuery({ ...effective, folder: id, view: id !== null && effective.view === 'deleted' ? 'all' : effective.view })}
          onManage={() => setManageOpen(true)}
        />
      ) : null}
      <View
        style={[
          styles.headerRow,
          {
            borderColor: t.color.separator,
            borderTopWidth: t.size.separatorWidth,
            borderBottomWidth: t.size.separatorWidth,
          },
        ]}
      >
        <View style={{ width: 44 }} />
        <Text
          testID="agreements-heading"
          numberOfLines={1}
          style={{
            flex: 1,
            textAlign: 'center',
            color: t.color.text,
            fontSize: 15,
            fontWeight: '600',
            fontFamily: t.font.family,
          }}
        >
          {`${effective.quick !== null ? QUICK_LABEL[effective.quick] : VIEW_LABEL[effective.view]} · ${DATE_LABEL[effective.date]}`}
        </Text>
        <Pressable
          testID="agreements-filter"
          onPress={() => setFilterOpen(true)}
          accessibilityRole="button"
          accessibilityLabel={activeCount > 0 ? `Filter agreements, ${activeCount} active` : 'Filter agreements'}
          style={[styles.filterButton, { minWidth: t.size.minTouch, minHeight: t.size.minTouch }]}
        >
          <Svg
            width={22}
            height={22}
            viewBox="0 0 24 24"
            fill="none"
            stroke={t.color.text}
            strokeWidth={2}
            strokeLinecap="round"
          >
            <Path d="M4 6h16M7 12h10M10 18h4" />
          </Svg>
        </Pressable>
      </View>
    </View>
  );

  const empty = loading ? null : failed ? (
    <EmptyState title="Couldn’t load agreements" body="Pull down to try again." />
  ) : filtered ? (
    <EmptyState {...LIST_EMPTY.filtered} />
  ) : folder !== null ? (
    <EmptyState title={`Nothing in ${folder.name}`} body="Press and hold an agreement to move it here." />
  ) : (
    <EmptyState {...LIST_EMPTY[effective.view]} />
  );

  if (deletedView) {
    const sentDeleted = visible.flatMap((r) => (r.kind === 'sent' ? [r.item] : []));
    const receivedDeleted = visible.flatMap((r) => (r.kind === 'received' ? [r.item] : []));
    return (
      <View style={{ flex: 1, backgroundColor: t.color.screen, paddingTop: insets.top }}>
        {header}
        <DeletedInboxView
          items={list.isPending ? null : receivedDeleted}
          loading={list.isPending}
          failed={list.isError}
          online={online}
          busyId={busyId}
          refreshing={refreshing}
          onRefresh={() => void refresh()}
          onRestore={(i) => void restoreReceived(i)}
          sent={{ items: forbidden ? null : list.isPending ? undefined : sentDeleted, loading: list.isPending, failed: list.isError, onRestore: (i) => void restoreSent(i) }}
        />
        <FilterSheet visible={filterOpen} query={effective} senders={senders} showSender={showSender} onApply={setQuery} onClose={() => setFilterOpen(false)} />
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: t.color.screen, paddingTop: insets.top }}>
      <FlatList
        data={visible}
        keyExtractor={(r) => r.key}
        ListHeaderComponent={header}
        ListEmptyComponent={empty}
        renderItem={({ item, index }) => (
          <Card
            style={[
              styles.rowCard,
              index === 0 ? styles.first : null,
              index === visible.length - 1 ? styles.last : null,
            ]}
          >
            <SwipeActions
              actions={rowActions.actionsFor(item)}
              subject={item.subject}
              onAction={(k) => rowActions.run(item, k)}
              onOpen={rowActions.onRowOpen}
            >
              <AgreementRowItem
                row={item}
                onPress={open}
                last={index === visible.length - 1}
                actions={rowActions.actionsFor(item)}
                onAction={rowActions.run}
                onLongPress={(r) => setMoving(folderTargetFor(r))}
              />
            </SwipeActions>
          </Card>
        )}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void refresh()}
            tintColor={t.color.accent}
          />
        }
        // LM-4 — the next server page as the list nears its end.
        onEndReached={() => {
          if (list.hasNextPage && !list.isFetchingNextPage) void list.fetchNextPage();
        }}
        onEndReachedThreshold={0.5}
        contentContainerStyle={{ paddingBottom: barSpace }}
        keyboardShouldPersistTaps="handled"
      />
      <FilterSheet visible={filterOpen} query={effective} senders={senders} showSender={showSender} onApply={setQuery} onClose={() => setFilterOpen(false)} />
      {rowActions.sheets}
      <ManageFoldersSheet visible={manageOpen} onClose={() => setManageOpen(false)} />
      <MoveToFolderSheet target={moving} onClose={() => setMoving(null)} />
    </View>
  );
}

const styles = StyleSheet.create({
  pad: { marginHorizontal: 16 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  needsCard: { borderRadius: 16, padding: 16, gap: 6 },
  needsButton: {
    marginTop: 8,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 46,
    paddingHorizontal: 8,
  },
  filterButton: { alignItems: 'center', justifyContent: 'center', borderRadius: 22 },
  rowCard: { marginHorizontal: 16, borderRadius: 0 },
  first: { borderTopLeftRadius: 12, borderTopRightRadius: 12, marginTop: 8 },
  last: { borderBottomLeftRadius: 12, borderBottomRightRadius: 12 },
});

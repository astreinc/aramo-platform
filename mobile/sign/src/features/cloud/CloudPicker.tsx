// SIGN-FREE-PARITY-1 A3 §5.2–§5.5 — the full-screen cloud picker of New envelope → Documents.
// Header: the provider's name and "Connected as …". Top: a segmented control for the views
// the provider has (Recent · top folder · Shared; CLOUD_PROVIDER_VIEWS) and a search field.
// Body: a folder path to tap back through, then the rows (type icon, name, "Modified · size";
// folders a chevron, files a check circle). Bottom bar above the navigation-bar inset:
// "N selected" and Add / Add N. Rules and words: @aramo/sign-client (cloud-picker.ts).
import {
  CLOUD_PICKER_COPY,
  CLOUD_PROVIDER_LABELS,
  cloudItemState,
  cloudProviderHasView,
  cloudSizeLabel,
  sortCloudItems,
  toggleCloudPick,
  type CloudPick,
  type CloudPickerItem,
  type CloudProviderId,
} from '@aramo/sign-client';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, FlatList, Modal, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Path } from 'react-native-svg';

import { isApiError } from '../../api/errors';
import { refusalMessage } from '../../api/refusalMessages';
import { useServices } from '../../app/ServicesContext';
import { Button } from '../../components/Button';
import { useTheme } from '../../theme';
import { shortDate } from '../inbox/agreementsModel';
import {
  cloudRowLabel,
  listCloudItems,
  needsReconnect,
  openingPlace,
  rememberPlace,
  sortViewOf,
  type CloudPlace,
  type CloudTab,
} from './cloudPickerModel';
import { cloudKeys, connectCloudProvider, loadCloudProviders, type OpenAuthSession } from './cloudStorage';

/** How long typing pauses before the search runs. */
export const CLOUD_SEARCH_DEBOUNCE_MS = 350;

export const CLOUD_PICKER_ICONS = {
  folder: 'M3 7a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z',
  file: 'M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8zM14 3v5h5',
  word: 'M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8zM14 3v5h5M8 12l1.5 5 2.5-4 2.5 4 1.5-5',
  chevron: 'M9 6l6 6-6 6',
  check: 'M7 12.5l3.2 3.2L17 9',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4',
  clear: 'M18 6 6 18M6 6l12 12',
} as const;

export function Glyph({ d, size = 22, color, width = 1.8 }: { d: string; size?: number; color: string; width?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round">
      <Path d={d} />
    </Svg>
  );
}

function tabLabel(provider: CloudProviderId, tab: CloudTab): string {
  if (tab === 'recent') return CLOUD_PICKER_COPY.recent;
  if (tab === 'shared') return CLOUD_PICKER_COPY.shared;
  return CLOUD_PICKER_COPY.root(provider);
}

export function CloudPicker({
  provider,
  onClose,
  onAdd,
  openAuth,
  includeWord,
}: {
  readonly provider: CloudProviderId;
  readonly onClose: () => void;
  /** The chosen files, in the order they were ticked. The picker closes first. */
  readonly onAdd: (picks: readonly CloudPick[]) => void;
  readonly openAuth: OpenAuthSession;
  /** Word files are listed only while the app uploads Word (the server converts them). */
  readonly includeWord: boolean;
}) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const { workspace } = useServices();
  const qc = useQueryClient();
  const [place, setPlace] = useState<CloudPlace>(() => openingPlace(provider));
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState('');
  const [selected, setSelected] = useState<readonly CloudPick[]>([]);
  const [capped, setCapped] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);

  useEffect(() => rememberPlace(provider, place), [provider, place]);
  useEffect(() => {
    const id = setTimeout(() => setQ(typed.trim()), CLOUD_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [typed]);

  const connections = useQuery({ queryKey: cloudKeys.all, queryFn: () => loadCloudProviders(workspace) });
  const account = connections.data?.find((r) => r.provider === provider)?.account_label ?? null;

  const folderId = place.path[place.path.length - 1]?.id ?? null;
  const list = useInfiniteQuery({
    queryKey: [...cloudKeys.all, 'items', provider, place.tab, folderId, q, includeWord] as const,
    queryFn: ({ pageParam }) => listCloudItems(workspace, provider, { place, q, includeWord, cursor: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
    retry: false,
  });
  const rows = useMemo(
    () => sortCloudItems((list.data?.pages ?? []).flatMap((p) => p.items as CloudPickerItem[]), null, sortViewOf(place, q)),
    [list.data, place, q],
  );
  const ids = new Set(selected.map((p) => p.id));
  const tabs: CloudTab[] = [
    ...(cloudProviderHasView(provider, 'recent') ? (['recent'] as const) : []),
    'root',
    ...(cloudProviderHasView(provider, 'shared') ? (['shared'] as const) : []),
  ];
  const reconnect = list.isError && needsReconnect(list.error);

  const go = (next: CloudPlace) => {
    setTyped('');
    setQ('');
    setPlace(next);
  };

  const tap = (item: CloudPickerItem) => {
    if (item.kind === 'folder') {
      go({ tab: place.tab, path: [...place.path, { id: item.id, name: item.name }] });
      return;
    }
    const out = toggleCloudPick(selected, item);
    setSelected(out.selected);
    setCapped(out.capped);
  };

  const doReconnect = async () => {
    setReconnecting(true);
    try {
      const outcome = await connectCloudProvider(workspace, provider, openAuth);
      if (outcome === 'connected') {
        await qc.invalidateQueries({ queryKey: cloudKeys.all });
      }
    } catch {
      // The banner stays; the user can try again.
    } finally {
      setReconnecting(false);
    }
  };

  const crumbs: { label: string; onPress: (() => void) | null }[] = q
    ? [{ label: CLOUD_PICKER_COPY.search_results, onPress: null }]
    : [
        { label: tabLabel(provider, place.tab), onPress: place.path.length > 0 ? () => go({ tab: place.tab, path: [] }) : null },
        ...place.path.map((f, i) => ({
          label: f.name,
          onPress: i < place.path.length - 1 ? () => go({ tab: place.tab, path: place.path.slice(0, i + 1) }) : null,
        })),
      ];

  const n = selected.length;
  const empty = list.isSuccess && rows.length === 0;

  return (
    <Modal visible animationType="slide" presentationStyle="fullScreen" onRequestClose={onClose} statusBarTranslucent navigationBarTranslucent>
      <View testID="cloud-picker" style={[styles.root, { backgroundColor: t.color.screen, paddingTop: insets.top }]}>
        <View style={styles.header}>
          <View style={styles.headerText}>
            <Text accessibilityRole="header" style={[styles.title, { color: t.color.text, fontFamily: t.font.family }]}>
              {CLOUD_PROVIDER_LABELS[provider]}
            </Text>
            {account ? (
              <Text testID="cloud-picker-account" style={[styles.sub, { color: t.color.textSecondary, fontFamily: t.font.family }]}>
                {CLOUD_PICKER_COPY.connected_as(account)}
              </Text>
            ) : null}
          </View>
          <Button testID="cloud-picker-cancel" title={CLOUD_PICKER_COPY.cancel} variant="text" onPress={onClose} />
        </View>

        {tabs.length > 1 ? (
          <View accessibilityRole="tablist" style={[styles.segments, { backgroundColor: t.color.fill }]}>
            {tabs.map((tab) => {
              const on = !q && place.tab === tab;
              return (
                <Pressable
                  key={tab}
                  testID={`cloud-tab-${tab}`}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: on }}
                  onPress={() => go({ tab, path: [] })}
                  style={[styles.segment, on ? { backgroundColor: t.color.surface } : null]}
                >
                  <Text numberOfLines={1} style={{ color: t.color.text, fontSize: 14, fontWeight: on ? '600' : '400', fontFamily: t.font.family }}>
                    {tabLabel(provider, tab)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        <View style={[styles.search, { backgroundColor: t.color.fill }]}>
          <Glyph d={CLOUD_PICKER_ICONS.search} size={18} color={t.color.textSecondary} />
          <TextInput
            testID="cloud-search"
            value={typed}
            onChangeText={setTyped}
            placeholder={CLOUD_PICKER_COPY.search(provider)}
            placeholderTextColor={t.color.textSecondary}
            accessibilityLabel={CLOUD_PICKER_COPY.search(provider)}
            returnKeyType="search"
            autoCorrect={false}
            onSubmitEditing={() => setQ(typed.trim())}
            style={[styles.searchInput, { color: t.color.text, fontFamily: t.font.family }]}
          />
          {typed ? (
            <Pressable testID="cloud-search-clear" accessibilityRole="button" accessibilityLabel={CLOUD_PICKER_COPY.clear_search} onPress={() => go(place)} style={styles.iconButton}>
              <Glyph d={CLOUD_PICKER_ICONS.clear} size={18} color={t.color.textSecondary} />
            </Pressable>
          ) : null}
        </View>

        <View accessibilityLabel={CLOUD_PICKER_COPY.folder_path} style={styles.crumbs}>
          {crumbs.map((c, i) => (
            <View key={`${i}-${c.label}`} style={styles.crumbItem}>
              {i > 0 ? <Glyph d={CLOUD_PICKER_ICONS.chevron} size={14} color={t.color.textSecondary} /> : null}
              {c.onPress ? (
                <Pressable testID={`cloud-crumb-${i}`} accessibilityRole="button" onPress={c.onPress} style={styles.crumbButton}>
                  <Text style={{ color: t.color.accent, fontSize: 14, fontFamily: t.font.family }}>{c.label}</Text>
                </Pressable>
              ) : (
                <Text style={[styles.crumbButton, { color: t.color.text, fontSize: 14, fontWeight: '600', fontFamily: t.font.family }]}>{c.label}</Text>
              )}
            </View>
          ))}
        </View>

        {reconnect ? (
          <View testID="cloud-reconnect" accessibilityRole="alert" style={[styles.banner, { backgroundColor: t.color.destructiveTint }]}>
            <Text style={{ color: t.color.text, fontSize: 15, lineHeight: 21, fontFamily: t.font.family }}>{CLOUD_PICKER_COPY.reconnect_banner(provider)}</Text>
            <Button testID="cloud-reconnect-button" title={CLOUD_PICKER_COPY.reconnect} variant="secondary" busy={reconnecting} onPress={() => void doReconnect()} />
          </View>
        ) : list.isError ? (
          <Text accessibilityRole="alert" style={[styles.message, { color: t.color.destructive, fontFamily: t.font.family }]}>
            {isApiError(list.error) ? refusalMessage(list.error) : 'Something went wrong. Try again.'}
          </Text>
        ) : null}

        <FlatList
          testID="cloud-list"
          data={rows}
          keyExtractor={(i) => i.id}
          style={styles.list}
          initialNumToRender={20}
          onEndReachedThreshold={0.5}
          onEndReached={() => {
            if (list.hasNextPage && !list.isFetchingNextPage) void list.fetchNextPage();
          }}
          ListEmptyComponent={
            list.isPending ? (
              <ActivityIndicator color={t.color.accent} style={{ marginTop: 24 }} />
            ) : empty ? (
              <Text style={[styles.message, { color: t.color.textSecondary, fontFamily: t.font.family }]}>
                {q ? CLOUD_PICKER_COPY.no_match(q) : CLOUD_PICKER_COPY.empty}
              </Text>
            ) : null
          }
          ListFooterComponent={list.isFetchingNextPage ? <ActivityIndicator color={t.color.accent} style={{ margin: 16 }} /> : null}
          renderItem={({ item }) => <CloudItemRow item={item} selected={ids.has(item.id)} onPress={() => tap(item)} />}
        />

        <View style={[styles.bar, { borderTopColor: t.color.separator, backgroundColor: t.color.surface, paddingBottom: Math.max(insets.bottom, 12) }]}>
          <View style={styles.barText}>
            <Text testID="cloud-selected" accessibilityLiveRegion="polite" style={{ color: t.color.text, fontSize: 15, fontWeight: n > 0 ? '600' : '400', fontFamily: t.font.family }}>
              {n > 0 ? CLOUD_PICKER_COPY.selected(n) : CLOUD_PICKER_COPY.hint_touch}
            </Text>
            {capped ? (
              <Text testID="cloud-cap" accessibilityRole="alert" style={{ color: t.color.destructive, fontSize: 13, fontFamily: t.font.family }}>
                {CLOUD_PICKER_COPY.cap}
              </Text>
            ) : null}
          </View>
          <Button testID="cloud-add" title={CLOUD_PICKER_COPY.add_short(n)} accessibilityLabel={CLOUD_PICKER_COPY.add(n)} disabled={n === 0} onPress={() => onAdd(selected)} />
        </View>
      </View>
    </Modal>
  );
}

/** One listing row (also the SharePoint picker's, Phase 3 R-7). */
export function CloudItemRow({ item, selected, onPress }: { readonly item: CloudPickerItem; readonly selected: boolean; readonly onPress: () => void }) {
  const t = useTheme();
  const folder = item.kind === 'folder';
  const state = cloudItemState(item);
  const disabled = !folder && !state.selectable;
  const meta = [shortDate(item.modified_at) || null, folder ? null : cloudSizeLabel(item.size)].filter((x): x is string => x !== null).join(' · ');
  const dim = disabled ? 0.45 : 1;
  return (
    <Pressable
      testID={`cloud-item-${item.id}`}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole={folder ? 'button' : 'checkbox'}
      accessibilityLabel={cloudRowLabel(item, selected)}
      accessibilityState={folder ? { disabled: false } : { checked: selected, disabled }}
      style={[styles.row, { borderBottomColor: t.color.separator, borderBottomWidth: t.size.separatorWidth, minHeight: Math.max(56, t.size.minTouch) }]}
    >
      <View style={{ opacity: dim }}>
        <Glyph d={folder ? CLOUD_PICKER_ICONS.folder : state.converted ? CLOUD_PICKER_ICONS.word : CLOUD_PICKER_ICONS.file} color={folder ? t.color.accent : t.color.text} />
      </View>
      <View style={[styles.rowText, { opacity: dim }]}>
        <Text style={{ color: t.color.text, fontSize: 16, fontFamily: t.font.family }}>{item.name}</Text>
        {meta ? <Text style={{ color: t.color.textSecondary, fontSize: 13, fontFamily: t.font.family }}>{meta}</Text> : null}
        {state.reason ? <Text style={{ color: t.color.textSecondary, fontSize: 13, fontWeight: '600', fontFamily: t.font.family }}>{state.reason}</Text> : null}
        {state.converted ? (
          <View style={[styles.badge, { backgroundColor: t.color.tint }]}>
            <Text style={{ color: t.color.accent, fontSize: 12, fontWeight: '600', fontFamily: t.font.family }}>{CLOUD_PICKER_COPY.converted}</Text>
          </View>
        ) : null}
      </View>
      {folder ? (
        <Glyph d={CLOUD_PICKER_ICONS.chevron} size={18} color={t.color.textSecondary} />
      ) : (
        <View
          testID={selected ? `cloud-checked-${item.id}` : undefined}
          style={[
            styles.check,
            { borderColor: selected ? t.color.accent : t.color.textSecondary, backgroundColor: selected ? t.color.accent : 'transparent', opacity: dim },
          ]}
        >
          {selected ? <Glyph d={CLOUD_PICKER_ICONS.check} size={16} color={t.color.white} width={2.4} /> : null}
        </View>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', paddingLeft: 16, paddingRight: 4, paddingVertical: 8, gap: 8 },
  headerText: { flex: 1, minWidth: 0 },
  title: { fontSize: 20, fontWeight: '700' },
  sub: { fontSize: 13, marginTop: 2 },
  segments: { flexDirection: 'row', marginHorizontal: 16, borderRadius: 10, padding: 3, gap: 3 },
  segment: { flex: 1, minHeight: 44, borderRadius: 8, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6 },
  search: { flexDirection: 'row', alignItems: 'center', marginHorizontal: 16, marginTop: 10, borderRadius: 10, paddingLeft: 10, minHeight: 44 },
  searchInput: { flex: 1, fontSize: 16, paddingHorizontal: 8, paddingVertical: 8 },
  iconButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  crumbs: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', paddingHorizontal: 12, paddingTop: 6 },
  crumbItem: { flexDirection: 'row', alignItems: 'center' },
  crumbButton: { minHeight: 44, paddingHorizontal: 4, justifyContent: 'center', textAlignVertical: 'center', lineHeight: 44 },
  banner: { marginHorizontal: 16, marginVertical: 8, borderRadius: 12, padding: 12, gap: 8 },
  message: { fontSize: 15, lineHeight: 21, textAlign: 'center', padding: 24 },
  list: { flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 10 },
  rowText: { flex: 1, minWidth: 0, gap: 2 },
  badge: { alignSelf: 'flex-start', borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2, marginTop: 2 },
  check: { width: 24, height: 24, borderRadius: 12, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' },
  bar: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingTop: 10, borderTopWidth: StyleSheet.hairlineWidth },
  barText: { flex: 1, minWidth: 0, gap: 2 },
});

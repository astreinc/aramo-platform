// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-7 — the full-screen SharePoint
// picker of New envelope → Documents: the organization's granted libraries only (never anyone's own
// OneDrive). Top: one chip per library ("Site › Library") and a search field. Body: a folder path to
// tap back through, then the rows (the cloud picker's own rows). Bottom bar: "N selected" and Add.
// Rules and words: @aramo/sign-client (cloud-picker.ts, sharepoint.ts).
import {
  CLOUD_PICKER_COPY,
  SHAREPOINT_COPY,
  sharePointLibraryLabel,
  sortCloudItems,
  toggleCloudPick,
  type CloudPick,
  type CloudPickerItem,
  type SharePointLibraryView,
} from '@aramo/sign-client';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, FlatList, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { isApiError } from '../../api/errors';
import { refusalMessage } from '../../api/refusalMessages';
import { useServices } from '../../app/ServicesContext';
import { Button } from '../../components/Button';
import { useTheme } from '../../theme';

import { CLOUD_PICKER_ICONS, CLOUD_SEARCH_DEBOUNCE_MS, CloudItemRow, Glyph } from './CloudPicker';
import { listSharePointItems, sharePointKeys } from './sharePoint';

export function SharePointPicker({
  libraries,
  onClose,
  onAdd,
  includeWord,
}: {
  readonly libraries: readonly SharePointLibraryView[];
  readonly onClose: () => void;
  /** The chosen files of one library, in the order they were ticked. The picker closes first. */
  readonly onAdd: (lib: SharePointLibraryView, picks: readonly CloudPick[]) => void;
  readonly includeWord: boolean;
}) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const { workspace } = useServices();
  const [lib, setLib] = useState<SharePointLibraryView | null>(libraries[0] ?? null);
  const [path, setPath] = useState<readonly { readonly id: string; readonly name: string }[]>([]);
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState('');
  const [selected, setSelected] = useState<readonly CloudPick[]>([]);
  const [capped, setCapped] = useState(false);

  useEffect(() => {
    const id = setTimeout(() => setQ(typed.trim()), CLOUD_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [typed]);

  const folderId = path[path.length - 1]?.id ?? null;
  const list = useInfiniteQuery({
    queryKey: [...sharePointKeys.all, 'items', lib?.site_id ?? '', lib?.drive_id ?? '', folderId, q, includeWord] as const,
    queryFn: ({ pageParam }) => listSharePointItems(workspace, lib as SharePointLibraryView, { folderId, q, includeWord, cursor: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
    enabled: lib !== null,
    retry: false,
  });
  const rows = useMemo(() => sortCloudItems((list.data?.pages ?? []).flatMap((p) => p.items as CloudPickerItem[]), null, q ? 'search' : 'folder'), [list.data, q]);
  const ids = new Set(selected.map((p) => p.id));

  const choose = (next: SharePointLibraryView) => {
    setLib(next);
    setPath([]);
    setTyped('');
    setQ('');
    setSelected([]);
    setCapped(false);
  };
  const tap = (item: CloudPickerItem) => {
    if (item.kind === 'folder') {
      setTyped('');
      setQ('');
      setPath((p) => (q ? [{ id: item.id, name: item.name }] : [...p, { id: item.id, name: item.name }]));
      return;
    }
    const out = toggleCloudPick(selected, item);
    setSelected(out.selected);
    setCapped(out.capped);
  };

  const crumbs: { label: string; onPress: (() => void) | null }[] = q
    ? [{ label: CLOUD_PICKER_COPY.search_results, onPress: null }]
    : [
        { label: lib?.name ?? '', onPress: path.length > 0 ? () => setPath([]) : null },
        ...path.map((f, i) => ({ label: f.name, onPress: i < path.length - 1 ? () => setPath(path.slice(0, i + 1)) : null })),
      ];
  const n = selected.length;

  return (
    <Modal visible animationType="slide" presentationStyle="fullScreen" onRequestClose={onClose} statusBarTranslucent navigationBarTranslucent>
      <View testID="sharepoint-picker" style={[styles.root, { backgroundColor: t.color.screen, paddingTop: insets.top }]}>
        <View style={styles.header}>
          <View style={styles.headerText}>
            <Text accessibilityRole="header" style={[styles.title, { color: t.color.text, fontFamily: t.font.family }]}>
              {SHAREPOINT_COPY.source_button}
            </Text>
            <Text style={[styles.sub, { color: t.color.textSecondary, fontFamily: t.font.family }]}>{SHAREPOINT_COPY.picker_hint}</Text>
          </View>
          <Button testID="sharepoint-picker-cancel" title={CLOUD_PICKER_COPY.cancel} variant="text" onPress={onClose} />
        </View>

        <ScrollView horizontal showsHorizontalScrollIndicator={false} accessibilityLabel={SHAREPOINT_COPY.libraries} contentContainerStyle={styles.chips} style={styles.chipRow}>
          {libraries.map((l) => {
            const on = lib !== null && l.site_id === lib.site_id && l.drive_id === lib.drive_id;
            return (
              <Pressable
                key={`${l.site_id}|${l.drive_id}`}
                testID={`sharepoint-library-${l.drive_id}`}
                accessibilityRole="tab"
                accessibilityState={{ selected: on }}
                onPress={() => choose(l)}
                style={[styles.chip, { backgroundColor: on ? t.color.accent : t.color.fill }]}
              >
                <Text numberOfLines={1} style={{ color: on ? t.color.white : t.color.text, fontSize: 14, fontWeight: on ? '600' : '400', fontFamily: t.font.family }}>
                  {sharePointLibraryLabel(l)}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>

        <View style={[styles.search, { backgroundColor: t.color.fill }]}>
          <Glyph d={CLOUD_PICKER_ICONS.search} size={18} color={t.color.textSecondary} />
          <TextInput
            testID="sharepoint-search"
            value={typed}
            onChangeText={setTyped}
            placeholder={SHAREPOINT_COPY.search}
            placeholderTextColor={t.color.textSecondary}
            accessibilityLabel={SHAREPOINT_COPY.search}
            returnKeyType="search"
            autoCorrect={false}
            onSubmitEditing={() => setQ(typed.trim())}
            style={[styles.searchInput, { color: t.color.text, fontFamily: t.font.family }]}
          />
        </View>

        <View accessibilityLabel={CLOUD_PICKER_COPY.folder_path} style={styles.crumbs}>
          {crumbs.map((c, i) => (
            <View key={`${i}-${c.label}`} style={styles.crumbItem}>
              {i > 0 ? <Glyph d={CLOUD_PICKER_ICONS.chevron} size={14} color={t.color.textSecondary} /> : null}
              {c.onPress ? (
                <Pressable testID={`sharepoint-crumb-${i}`} accessibilityRole="button" onPress={c.onPress} style={styles.crumbButton}>
                  <Text style={{ color: t.color.accent, fontSize: 14, fontFamily: t.font.family }}>{c.label}</Text>
                </Pressable>
              ) : (
                <Text style={[styles.crumbButton, { color: t.color.text, fontSize: 14, fontWeight: '600', fontFamily: t.font.family }]}>{c.label}</Text>
              )}
            </View>
          ))}
        </View>

        {list.isError ? (
          <Text accessibilityRole="alert" style={[styles.message, { color: t.color.destructive, fontFamily: t.font.family }]}>
            {isApiError(list.error) ? refusalMessage(list.error) : 'Something went wrong. Try again.'}
          </Text>
        ) : null}

        <FlatList
          testID="sharepoint-list"
          data={rows}
          keyExtractor={(i) => i.id}
          style={styles.list}
          initialNumToRender={20}
          onEndReachedThreshold={0.5}
          onEndReached={() => {
            if (list.hasNextPage && !list.isFetchingNextPage) void list.fetchNextPage();
          }}
          ListEmptyComponent={
            list.isPending && lib !== null ? (
              <ActivityIndicator color={t.color.accent} style={{ marginTop: 24 }} />
            ) : list.isSuccess ? (
              <Text style={[styles.message, { color: t.color.textSecondary, fontFamily: t.font.family }]}>{q ? CLOUD_PICKER_COPY.no_match(q) : CLOUD_PICKER_COPY.empty}</Text>
            ) : null
          }
          ListFooterComponent={list.isFetchingNextPage ? <ActivityIndicator color={t.color.accent} style={{ margin: 16 }} /> : null}
          renderItem={({ item }) => <CloudItemRow item={item} selected={ids.has(item.id)} onPress={() => tap(item)} />}
        />

        <View style={[styles.bar, { borderTopColor: t.color.separator, backgroundColor: t.color.surface, paddingBottom: Math.max(insets.bottom, 12) }]}>
          <View style={styles.barText}>
            <Text testID="sharepoint-selected" accessibilityLiveRegion="polite" style={{ color: t.color.text, fontSize: 15, fontWeight: n > 0 ? '600' : '400', fontFamily: t.font.family }}>
              {n > 0 ? CLOUD_PICKER_COPY.selected(n) : CLOUD_PICKER_COPY.hint_touch}
            </Text>
            {capped ? (
              <Text accessibilityRole="alert" style={{ color: t.color.destructive, fontSize: 13, fontFamily: t.font.family }}>
                {CLOUD_PICKER_COPY.cap}
              </Text>
            ) : null}
          </View>
          <Button
            testID="sharepoint-add"
            title={CLOUD_PICKER_COPY.add_short(n)}
            accessibilityLabel={CLOUD_PICKER_COPY.add(n)}
            disabled={n === 0 || lib === null}
            onPress={() => {
              if (lib !== null) onAdd(lib, selected);
            }}
          />
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', paddingLeft: 16, paddingRight: 4, paddingVertical: 8, gap: 8 },
  headerText: { flex: 1, minWidth: 0 },
  title: { fontSize: 20, fontWeight: '700' },
  sub: { fontSize: 13, marginTop: 2 },
  chipRow: { flexGrow: 0 },
  chips: { paddingHorizontal: 16, gap: 8 },
  chip: { minHeight: 44, borderRadius: 22, paddingHorizontal: 14, alignItems: 'center', justifyContent: 'center', maxWidth: 260 },
  search: { flexDirection: 'row', alignItems: 'center', marginHorizontal: 16, marginTop: 10, borderRadius: 10, paddingLeft: 10, minHeight: 44 },
  searchInput: { flex: 1, fontSize: 16, paddingHorizontal: 8, paddingVertical: 8 },
  crumbs: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', paddingHorizontal: 12, paddingTop: 6 },
  crumbItem: { flexDirection: 'row', alignItems: 'center' },
  crumbButton: { minHeight: 44, paddingHorizontal: 4, justifyContent: 'center', textAlignVertical: 'center', lineHeight: 44 },
  message: { fontSize: 15, lineHeight: 21, textAlign: 'center', padding: 24 },
  list: { flex: 1 },
  bar: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingTop: 10, borderTopWidth: StyleSheet.hairlineWidth },
  barText: { flex: 1, minWidth: 0, gap: 2 },
});

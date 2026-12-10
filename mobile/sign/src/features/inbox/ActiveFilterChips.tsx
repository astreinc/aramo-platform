// LIST-MODEL-1 (LOCKED 2026-12-10) LM-4 (§3.5, §3.8) — the active filters under the search, each
// removable, and Clear all. The chips and their words are the shared model's (activeFilterChips),
// the same as Sign web.
import { FILTER_PANEL_COPY, activeFilterChips, clearFilters, type AgreementsQuery } from '@aramo/sign-client';
import { Pressable, ScrollView, StyleSheet, Text } from 'react-native';

import { useTheme } from '../../theme';

export function ActiveFilterChips({
  query,
  senderName,
  onChange,
}: {
  readonly query: AgreementsQuery;
  readonly senderName?: string | null;
  readonly onChange: (q: AgreementsQuery) => void;
}) {
  const t = useTheme();
  const chips = activeFilterChips(query, { senderName: senderName ?? null });
  if (chips.length === 0) return null;
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.row} testID="filter-chips">
      {chips.map((c) => (
        <Pressable
          key={c.key}
          testID={`chip-${c.key}`}
          onPress={() => onChange({ ...query, ...c.clear, cursor: null })}
          accessibilityRole="button"
          accessibilityLabel={`Remove ${c.label}`}
          hitSlop={{ top: 6, bottom: 6 }}
          style={[styles.chip, { backgroundColor: t.color.surface, borderColor: t.color.separator, minHeight: t.platform === 'ios' ? 32 : 36 }]}
        >
          <Text numberOfLines={1} style={{ color: t.color.text, fontSize: 14, fontFamily: t.font.family }}>
            {c.label}
          </Text>
          <Text style={{ color: t.color.textSecondary, fontSize: 15 }}>×</Text>
        </Pressable>
      ))}
      <Pressable
        testID="chips-clear-all"
        onPress={() => onChange(clearFilters(query))}
        accessibilityRole="button"
        hitSlop={{ top: 6, bottom: 6 }}
        style={[styles.chip, { borderColor: 'transparent' }]}
      >
        <Text style={{ color: t.color.accent, fontSize: 14, fontWeight: '600', fontFamily: t.font.family }}>{FILTER_PANEL_COPY.clearAll}</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  row: { gap: 8, paddingHorizontal: 16, alignItems: 'center' },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, borderRadius: 16, borderWidth: 1, paddingHorizontal: 12 },
});

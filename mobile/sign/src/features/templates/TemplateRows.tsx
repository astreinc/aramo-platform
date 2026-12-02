// Template rows (handoff §2A "Templates"): a 42px tile, the name, the returned metadata
// ("{document type} · Version {n}"), the description and a blue **Use** pill. The whole
// row is one button. Shared by the Templates screen and the Add documents sheet.
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Svg, { Path } from 'react-native-svg';

import { Card } from '../../components/Card';
import { useTheme } from '../../theme';
import type { SenderTemplate } from '../send/templates';
import type { TemplateRowModel } from './templatesModel';

export const ICON_TEMPLATE = 'M4 4h16v16H4zM4 9h16M9 9v11';

export function TemplateRows({
  rows,
  onUse,
  disabled,
  onToggleFavorite,
  onPreview,
}: {
  readonly rows: readonly TemplateRowModel[];
  readonly onUse: (template: SenderTemplate) => void;
  readonly disabled?: boolean;
  /** M-A12 W1-F — the star; shown only where the caller can save favorites. */
  readonly onToggleFavorite?: (template: SenderTemplate) => void;
  /** FIXED-PREVIEW-1 A1-3 — Preview (the template's pages); shown where the caller offers it. */
  readonly onPreview?: (template: SenderTemplate) => void;
}) {
  const t = useTheme();
  return (
    <Card>
      {rows.map((r, i) => {
        const tile = (
          <View style={[styles.tile, { backgroundColor: t.color.tint }]}>
            <Svg width={20} height={20} viewBox="0 0 24 24" fill="none" stroke={t.color.onTint} strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
              <Path d={ICON_TEMPLATE} />
            </Svg>
          </View>
        );
        const details = (
          <View style={styles.text}>
            <Text style={{ color: t.color.text, fontFamily: t.font.family, ...t.type.rowTitle }}>{r.title}</Text>
            {r.meta ? (
              <Text style={{ color: t.color.textSecondary, fontSize: 13, fontFamily: t.font.family }}>{r.meta}</Text>
            ) : null}
            {r.description ? (
              <Text style={{ color: t.color.textSecondary, fontSize: 13, lineHeight: 18, marginTop: 2, fontFamily: t.font.family }}>
                {r.description}
              </Text>
            ) : null}
            {/* TEMPLATE-SYNC-1 S-11 — the server-flag badge (no update on the phone). */}
            {r.badge ? (
              <Text testID={`template-badge-${i}`} style={{ color: t.color.onTint, fontSize: 12, fontWeight: '600', marginTop: 2, fontFamily: t.font.family }}>
                {r.badge}
              </Text>
            ) : null}
          </View>
        );
        const star = onToggleFavorite ? (
          <Pressable
            testID={`template-star-${i}`}
            onPress={() => onToggleFavorite(r.template)}
            disabled={disabled}
            accessibilityRole="button"
            accessibilityLabel={r.template.favorite ? `Remove ${r.title} from favorites` : `Add ${r.title} to favorites`}
            accessibilityState={{ selected: r.template.favorite === true, disabled: !!disabled }}
            hitSlop={8}
            style={styles.star}
          >
            <Text style={{ fontSize: 22, color: r.template.favorite ? '#F5A623' : t.color.textTertiary }}>
              {r.template.favorite ? '★' : '☆'}
            </Text>
          </Pressable>
        ) : null;
        const preview = onPreview ? (
          <Pressable
            testID={`template-preview-${i}`}
            onPress={() => onPreview(r.template)}
            disabled={disabled}
            accessibilityRole="button"
            accessibilityLabel={`Preview ${r.title}`}
            accessibilityState={{ disabled: !!disabled }}
            hitSlop={8}
            style={[styles.preview, { opacity: disabled ? 0.42 : 1 }]}
          >
            <Text style={{ color: t.color.accent, fontSize: 14, fontWeight: '600', fontFamily: t.font.family }}>Preview</Text>
          </Pressable>
        ) : null;
        const use = (
          <View style={[styles.use, { backgroundColor: t.color.accent, opacity: disabled ? 0.42 : 1 }]}>
            <Text style={{ color: t.color.white, fontSize: 14, fontWeight: '600', fontFamily: t.font.family }}>Use</Text>
          </View>
        );
        // TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 2 — where the star and Preview are shown, the
        // name and details take the full width and the controls go on a second line (the
        // name no longer wraps letter by letter). Rows without them keep one line.
        const twoLines = star !== null || preview !== null;
        return (
          <Pressable
            key={r.template.id || `${r.title}-${i}`}
            onPress={() => onUse(r.template)}
            disabled={disabled}
            accessibilityRole="button"
            accessibilityLabel={`Use ${r.accessibilityLabel}`}
            accessibilityState={{ disabled: !!disabled }}
            testID={`template-${i}`}
            android_ripple={t.platform === 'android' ? { color: t.color.fill } : undefined}
            style={({ pressed }) => [
              twoLines ? styles.stacked : styles.row,
              { minHeight: t.size.minTouch + 18 },
              i < rows.length - 1
                ? { borderBottomWidth: t.size.separatorWidth, borderBottomColor: t.color.separator }
                : null,
              pressed && t.platform === 'ios' ? { backgroundColor: t.color.fill } : null,
            ]}
          >
            {twoLines ? (
              <>
                <View testID={`template-head-${i}`} style={styles.head}>
                  {tile}
                  {details}
                </View>
                <View testID={`template-controls-${i}`} style={styles.controls}>
                  {star}
                  {preview}
                  {use}
                </View>
              </>
            ) : (
              <>
                {tile}
                {details}
                {use}
              </>
            )}
          </Pressable>
        );
      })}
    </Card>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 13 },
  stacked: { flexDirection: 'column', gap: 6, paddingHorizontal: 16, paddingVertical: 13 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  controls: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 12 },
  tile: { width: 42, height: 42, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  text: { flex: 1, minWidth: 0, gap: 2 },
  star: { minWidth: 36, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  preview: { minHeight: 44, paddingHorizontal: 4, alignItems: 'center', justifyContent: 'center' },
  use: { minHeight: 32, borderRadius: 16, paddingHorizontal: 14, alignItems: 'center', justifyContent: 'center' },
});

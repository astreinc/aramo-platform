// A placed field on the editor canvas (handoff §4.6 "Field on the canvas"): 1.5px
// border in the signer's colour with a 12% fill; selected: 2px border, 19% fill, a 3px
// ring and an 18px round resize handle at the bottom-right. Tap selects; a drag starts
// after 4px and stays inside the page; the handle resizes down to 14×12 points.
// Screen readers get the field label and the selection panel's move/resize controls
// (handoff §7) instead of gestures.
import { fieldLabelFontSize } from '@aramo/sign-client';
import { useEffect, useState } from 'react';
import { Image, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import Svg, { Path } from 'react-native-svg';

import { useTheme } from '../../theme';
import type { EditorAction, EditorField } from './editorReducer';
import { FIELD_TYPE_SPECS } from './fieldTypes';
import { editorToScreenBox, type PageSize } from './geometry';
import { createFieldGestures } from './fieldGestures';

const HANDLE = 18;

function alpha(hex: string, a: number): string {
  const n = Math.round(a * 255)
    .toString(16)
    .padStart(2, '0');
  return /^#[0-9a-f]{6}$/i.test(hex) ? `${hex}${n}` : hex;
}

/**
 * M-A12 W1-A — "Sign a document" fills each placed field immediately: the value shown in
 * the box (the adopted signature / initials image, or the text).
 */
export type FieldFill =
  | { readonly kind: 'image'; readonly uri: string }
  | { readonly kind: 'text'; readonly text: string };

export interface FieldBoxProps {
  readonly field: EditorField;
  readonly page: PageSize;
  /** dp per point. */
  readonly scale: number;
  readonly color: string;
  readonly selected: boolean;
  readonly accessibilityLabel: string;
  readonly dispatch: (a: EditorAction) => void;
  /** Lets the canvas stop scrolling while a field is dragged. */
  readonly onGesture?: (active: boolean) => void;
  /** The value to show instead of the type label (self-sign). */
  readonly fill?: FieldFill | null;
  /**
   * M-A14 — 'self' is the Sign Document look (a09, b02): no signer colour; Date, Name,
   * First Name, Company, Title and Text (and Last Name, Email) on the yellow fill; a
   * selected field shows grey corner handles (the bottom-right one resizes) and a red ✕.
   */
  readonly look?: 'send' | 'self';
}

/** M-A14 — the text-like types drawn on the yellow fill in Sign Document. */
export const YELLOW_FILL_TYPES: ReadonlySet<string> = new Set([
  'SIGN_DATE',
  'SIGNER_NAME',
  'TEXT',
  'FIRST_NAME',
  'LAST_NAME',
  'EMAIL',
  'COMPANY',
  'TITLE',
]);
export const SELF_FIELD_COLORS = {
  yellow: '#FFF59D',
  yellowBorder: '#CFC68A',
  handle: '#9A9EA8',
  remove: '#D0021B',
  checkbox: '#6B7280',
  text: '#1B2730',
  ink: '#0D1B4C',
} as const;
const MONO = Platform.select({ ios: 'Menlo', android: 'monospace', default: undefined });
const DOT = 10;

export function FieldBox({
  field,
  page,
  scale,
  color,
  selected,
  accessibilityLabel,
  dispatch,
  onGesture,
  fill,
  look = 'send',
}: FieldBoxProps) {
  const t = useTheme();
  const [gestures] = useState(() => createFieldGestures(dispatch, onGesture));
  // The gesture callbacks read the latest field, scale and page.
  useEffect(() => {
    gestures.setLive({ field, scale, page });
  }, [gestures, field, scale, page]);
  const box = editorToScreenBox(field, scale);

  const spec = FIELD_TYPE_SPECS[field.type];
  if (look === 'self') {
    const C = SELF_FIELD_COLORS;
    const yellow = YELLOW_FILL_TYPES.has(field.type);
    const border = selected
      ? { borderWidth: 1, borderColor: C.handle }
      : yellow
        ? { borderWidth: 1, borderColor: C.yellowBorder }
        : field.type === 'CHECKBOX'
          ? { borderWidth: 1.5, borderColor: C.checkbox }
          : { borderWidth: 1, borderColor: 'transparent' };
    const centred = field.type === 'CHECKBOX' || field.type === 'INITIALS' || field.type === 'SIGNATURE';
    return (
      <View
        {...gestures.move.panHandlers}
        testID={`field-${field.key}`}
        accessible
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ selected }}
        accessibilityHint={selected ? undefined : 'Selects the field'}
        accessibilityActions={[{ name: 'delete', label: 'Remove field' }]}
        onAccessibilityAction={(e) => {
          if (e.nativeEvent.actionName === 'delete') dispatch({ type: 'delete', key: field.key });
        }}
        onAccessibilityTap={() => dispatch({ type: 'select', key: field.key })}
        style={[
          styles.selfBox,
          border,
          {
            left: box.x,
            top: box.y,
            width: box.width,
            height: box.height,
            backgroundColor: yellow ? C.yellow : 'transparent',
            alignItems: centred ? 'center' : 'flex-start',
          },
        ]}
      >
        {fill?.kind === 'image' ? (
          <Image
            testID={`field-fill-${field.key}`}
            source={{ uri: fill.uri }}
            style={styles.fillImage}
            resizeMode="contain"
            accessibilityIgnoresInvertColors
          />
        ) : fill?.kind === 'text' && fill.text ? (
          <Text
            testID={`field-fill-${field.key}`}
            numberOfLines={1}
            style={{ color: C.text, fontFamily: MONO, fontSize: Math.max(8, 11.5 * scale) }}
          >
            {fill.text}
          </Text>
        ) : field.type === 'CHECKBOX' ? null : (
          // TEMPLATES-PARITY-1 item 6 — the label fits its box (@aramo/sign-client fieldLabelFontSize).
          <Text
            testID={`label-of-${field.key}`}
            numberOfLines={1}
            ellipsizeMode="tail"
            style={[styles.selfLabel, { fontFamily: t.font.family, fontSize: fieldLabelFontSize(box.height, box.width, spec.label) }]}
            maxFontSizeMultiplier={1}
          >
            {spec.label}
          </Text>
        )}
        {selected ? (
          <>
            <View pointerEvents="none" style={[styles.dot, { left: -DOT / 2, top: -DOT / 2 }]} />
            <View pointerEvents="none" style={[styles.dot, { left: -DOT / 2, bottom: -DOT / 2 }]} />
            <View
              {...gestures.resize.panHandlers}
              accessible={false}
              importantForAccessibility="no"
              hitSlop={14}
              style={[styles.dot, { right: -DOT / 2, bottom: -DOT / 2 }]}
            />
            <Pressable
              testID="field-remove"
              onPress={() => dispatch({ type: 'delete', key: field.key })}
              accessibilityRole="button"
              accessibilityLabel="Remove field"
              hitSlop={10}
              style={styles.remove}
            >
              <Svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" strokeWidth={3} strokeLinecap="round">
                <Path d="M18 6 6 18M6 6l12 12" />
              </Svg>
            </Pressable>
          </>
        ) : null}
      </View>
    );
  }
  return (
    <View
      {...gestures.move.panHandlers}
      accessible
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected }}
      accessibilityHint={selected ? undefined : 'Selects the field'}
      accessibilityActions={[{ name: 'delete', label: 'Remove field' }]}
      onAccessibilityAction={(e) => {
        if (e.nativeEvent.actionName === 'delete') dispatch({ type: 'delete', key: field.key });
      }}
      onAccessibilityTap={() => dispatch({ type: 'select', key: field.key })}
      style={[
        styles.box,
        {
          left: box.x,
          top: box.y,
          width: box.width,
          height: box.height,
          borderColor: color,
          borderWidth: selected ? 2 : 1.5,
          backgroundColor: alpha(color, selected ? 0.19 : 0.12),
        },
        selected
          ? { shadowColor: color, shadowOpacity: 0.35, shadowRadius: 3, elevation: 2 }
          : null,
      ]}
    >
      {fill?.kind === 'image' ? (
        <Image
          testID={`field-fill-${field.key}`}
          source={{ uri: fill.uri }}
          style={styles.fillImage}
          resizeMode="contain"
          accessibilityIgnoresInvertColors
        />
      ) : fill?.kind === 'text' && fill.text ? (
        <Text
          testID={`field-fill-${field.key}`}
          numberOfLines={1}
          adjustsFontSizeToFit
          style={{ color: '#0B1F6B', fontSize: Math.max(9, Math.min(16, box.height * 0.6)) }}
        >
          {fill.text}
        </Text>
      ) : (
        // TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 6 — the label shrinks to fit its box (min 7,
        // then truncated): one rule with the web editor (@aramo/sign-client fieldLabelFontSize).
        // The box is fixed geometry, so the accessibility multiplier no longer enlarges it.
        <Text
          testID={`label-of-${field.key}`}
          numberOfLines={1}
          ellipsizeMode="tail"
          style={[
            styles.label,
            { color, fontFamily: t.font.family, fontSize: fieldLabelFontSize(box.height, box.width, `${spec.label}${field.required ? ' *' : ''}`) },
          ]}
          maxFontSizeMultiplier={1}
        >
          {spec.label}
          {field.required ? ' *' : ''}
        </Text>
      )}
      {selected ? (
        <>
          <View
            {...gestures.resize.panHandlers}
            accessible={false}
            importantForAccessibility="no"
            hitSlop={13}
            style={[styles.handle, { backgroundColor: color, borderColor: t.color.white }]}
          />
          {/* M-A19 — delete on the page (as Sign a document and DocuSign); Undo restores it. */}
          <Pressable
            testID="field-remove"
            onPress={() => dispatch({ type: 'delete', key: field.key })}
            accessibilityRole="button"
            accessibilityLabel={`Remove ${spec.label} field`}
            hitSlop={10}
            style={styles.remove}
          >
            <Svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" strokeWidth={3} strokeLinecap="round">
              <Path d="M18 6 6 18M6 6l12 12" />
            </Svg>
          </Pressable>
        </>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { position: 'absolute', borderRadius: 3, justifyContent: 'center', paddingHorizontal: 4 },
  label: { fontSize: 11, fontWeight: '600' },
  fillImage: { width: '100%', height: '100%' },
  selfBox: { position: 'absolute', justifyContent: 'center', paddingHorizontal: 4 },
  selfLabel: { fontSize: 11, fontWeight: '600', color: SELF_FIELD_COLORS.ink },
  dot: {
    position: 'absolute',
    width: DOT,
    height: DOT,
    borderRadius: DOT / 2,
    backgroundColor: SELF_FIELD_COLORS.handle,
  },
  remove: {
    position: 'absolute',
    right: -12,
    top: -12,
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: SELF_FIELD_COLORS.remove,
    alignItems: 'center',
    justifyContent: 'center',
  },
  handle: {
    position: 'absolute',
    right: -HANDLE / 2,
    bottom: -HANDLE / 2,
    width: HANDLE,
    height: HANDLE,
    borderRadius: HANDLE / 2,
    borderWidth: 2,
  },
});

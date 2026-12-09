// Step 3 "Fields" — the full field editor (handoff §4.6; directive §5 "Fields"; §10).
//   Toolbar: signer chips (dot, first name, field count), Undo (30 steps), zoom
//            Fit / 150 / 200 % (M-A13 #11, R-5). Wraps at large text sizes.
//   Canvas:  real PDF pages (PdfPageView) scrolling both ways; a picked tool outlines
//            the pages; tap to place (centred on the tap, inside the page).
//   Panel:   no selection -> hint + the tools (C-13's four, plus Name and Checkbox
//            when FEATURES.extraFieldTypes, M-A6 §2) + "Place at center";
//            selection -> "{Type} · {Signer}", Done, Assign, Required/Optional,
//            Settings (Name and Checkbox), move and resize controls (accessible
//            placement, handoff §7), Delete.
//   M-A12 W1-C: "Page n of N" with up / down arrows, Find in document (the server's
//            text layer, searched and highlighted on the device), the profile field
//            types, and the user's default field size. W1-A: self-sign shows each
//            placed field's value (fillFor) and its value editor (renderSelectionExtra).
//   M-A13 #2: the panel is capped at 40% of the editor; the canvas keeps at least 50%;
//            "Place at center" stays pinned above the bottom inset.
//   M-A19:   the Send flow uses the Sign Document tool row (one horizontally scrolling row
//            of icon tools, every type; the grid and "More fields" are gone) and a selected
//            field's red ✕ on the page (the panel's Delete button is gone). #3: placeRequest places and
//            selects a field at the centre of the page in view.
//   M-A14:   `selfSign` switches to the Sign Document look (a08–a10, b01, b02) — the
//            suggestion banner or a Find-only toolbar, full-width pages, the Find in
//            Document sheet, and a bottom sheet with the R-6 tool row, the armed-tool
//            hint, ▲▼ page buttons and Finish. The Send flow never sets it and is
//            unchanged.
//   FIELD-PARITY-1 P2-4: the Send flow's "Find fields" (toolbar; the deterministic detector, not an AI control) asks the server's
//            deterministic detector for every uploaded document; the suggestions are dashed
//            ghost boxes — tap one to add it for the active signer, press and hold (or the
//            accessibility action) to dismiss it; the panel offers Accept page / Accept all
//            (ONE undo step) / Dismiss all.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';

import { Button } from '../../components/Button';
import { Sheet } from '../../components/Sheet';
import { recipientColor, useTheme } from '../../theme';
import { randomId } from '../../util/ids';
import { suggestionReasonText } from '@aramo/sign-client';

import {
  editorReducer,
  fieldAccessibilityLabel,
  fieldCounts,
  groupMembers,
  initialEditorState,
  nextGroupKey,
  pendingEditorSuggestions,
  type EditorAction,
  type EditorField,
  type EditorSuggestion,
} from './editorReducer';
import { toEditorSuggestions, type WireSuggestion } from './senderSuggestions';
import { conditionsClearedText } from './conditions';
import { editableSettings, hasSettings } from './fieldSettings';
import { ConditionSettings, GeneralSettings, RadioSettings } from './FieldSettingsSheet';
import {
  FIELD_TYPE_SPECS,
  MAX_LABEL,
  isAuthoringFieldType,
  selfSignTools,
  sendTools,
  toolFieldTypes,
  zoomLabel,
  type AuthoringFieldType,
} from './fieldTypes';
import { scaleFor, screenToEditorPoint, wireToEditor, type Box, type PageSize } from './geometry';
import { FindBar, HighlightOverlay, ICON_DOWN, ICON_UP, PageNavigator } from '../find/FindBar';
import { FindSheet } from '../find/FindSheet';
import { pageLabel } from '../find/findModel';
import { useKeyboardHeight } from '../../components/sheetKeyboard';
import Svg, { Path } from 'react-native-svg';
import { useFind, type FindDoc } from '../find/useFind';
import { FieldBox, type FieldFill } from './FieldBox';
import { PdfPageView } from './PdfPageView';

export const ZOOM_LEVELS = [1, 1.5, 2] as const;
/** Points moved / resized per tap of an accessible control. */
export const NUDGE_POINTS = 4;

export interface EditorDocument {
  readonly key: string;
  readonly title: string;
}

export interface EditorRecipient {
  readonly key: string;
  readonly name: string;
}

export interface LoadedAsset {
  readonly base64: string;
  readonly pages: readonly PageSize[];
}

export interface FieldEditorProps {
  readonly documents: readonly EditorDocument[];
  readonly recipients: readonly EditorRecipient[];
  readonly initialFields: readonly EditorField[];
  readonly loadAsset: (docKey: string) => Promise<LoadedAsset>;
  readonly onFieldsChange: (fields: readonly EditorField[]) => void;
  /** M-A12 W1-A — the value each placed field shows (self-sign fills fields at once). */
  readonly fillFor?: (field: EditorField) => FieldFill | null;
  /** Called before a tool is picked; false stops it (e.g. adopt a signature first). */
  readonly onPickTool?: (type: AuthoringFieldType) => boolean;
  /** Extra controls in the selection panel (self-sign: the field's value). */
  readonly renderSelectionExtra?: (field: EditorField) => ReactNode;
  /** M-A12 W1-E.2 — the starting size of a placed field (1 = the type's default). */
  readonly fieldScale?: number;
  /** M-A12 W1-C.2 — how Find reads each document's text (keyed like `documents`). */
  readonly findDocs?: readonly FindDoc[];
  /** One signer (self-sign): the recipient chips are hidden. */
  readonly hideRecipients?: boolean;
  /** Extra toolbar controls (self-sign: the "…" menu). */
  readonly toolbarExtra?: ReactNode;
  /** M-A13 #3 — place this type at the centre of the page in view and select it (once per id). */
  readonly placeRequest?: { readonly type: AuthoringFieldType; readonly id: number } | null;
  /** M-A13 #2 — the system bottom inset when nothing below the editor already clears it. */
  readonly bottomInset?: number;
  /** M-A14 — the Sign Document look; never set by the Send flow. */
  readonly selfSign?: SelfSignChrome;
  /**
   * FIELD-PARITY-1 P2-4 — how "Find fields" reads each document's suggestions (keyed like
   * `documents`; null: not uploaded yet). Absent: no Suggest button.
   */
  /**
   * FIELD-PARITY-1 P3 S-5 — the server's sender_filled_fields_enabled: the settings sheet offers
   * sender-filled (and read-only) only while it is true (they ship dark).
   */
  readonly senderFilledEnabled?: boolean;
  readonly suggestDocs?: readonly SuggestDoc[];
  /**
   * SIGN-CORRECT-1 A1-2 — correction mode: the fields already on a sent envelope, drawn
   * read-only (never selected, moved or removed; not in the editor's state). Only the fields of
   * `recipients` (the added signers) can be placed.
   */
  readonly lockedFields?: readonly LockedField[];
}

/** SIGN-CORRECT-1 A1-2 — a stored field shown read-only; its box is in the WIRE frame. */
export interface LockedField extends Box {
  readonly key: string;
  readonly docKey: string;
  /** 0-based page index. */
  readonly page: number;
  readonly type: string;
}

export interface SuggestDoc {
  readonly docKey: string;
  readonly load: (() => Promise<readonly WireSuggestion[]>) | null;
}

export interface SelfSignChrome {
  /** The suggestion banner; null shows the Find toolbar instead (§1 item 4). */
  readonly banner: ReactNode | null;
  readonly onFinish: () => void;
  readonly finishDisabled?: boolean;
  /** Arm this tool (once per id): Finish without a signature arms Signature. */
  readonly armRequest?: { readonly type: AuthoringFieldType; readonly id: number } | null;
  /** A placed field was tapped (e.g. an unadopted signature opens the adopt sheet). */
  readonly onFieldTap?: (field: EditorField) => void;
  /** APP-SELFSIGN-PANEL-2 A1 — close the selected field's value editor (once per id): after Save. */
  readonly deselectRequest?: number | null;
}

const SELF_INK = '#0D1B4C';
const SELF_SECONDARY = '#4A5578';
const SELF_BACKDROP = '#F4F4F6';
const SELF_TOOL_CIRCLE = '#DCE4FF';
/** The tool sheet's rounded top overlaps the canvas by this much. */
const SELF_SHEET_OVERLAP = 26;

const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;

interface PageRef {
  readonly docKey: string;
  readonly page: number;
  readonly y: number;
}

export function FieldEditor({
  documents,
  recipients,
  initialFields,
  loadAsset,
  onFieldsChange,
  fillFor,
  onPickTool,
  renderSelectionExtra,
  fieldScale = 1,
  findDocs,
  hideRecipients = false,
  toolbarExtra,
  placeRequest = null,
  bottomInset = 0,
  selfSign,
  suggestDocs,
  senderFilledEnabled = false,
  lockedFields,
}: FieldEditorProps) {
  const t = useTheme();
  const { width: windowWidth, height: windowHeight, fontScale } = useWindowDimensions();
  // Android field test 2026-11-25 — on a short screen or with a large system font the three
  // toolbar rows above the pages grow, and with the pages holding 50% the bottom panel was left
  // too little room: its tool row was squeezed and the field icons cut in half. There the pages
  // may go down to 35% so the panel's tools and "Place at center" always fit whole.
  // UAT correction (2026-12-03) — the host's own header can take a third of the screen (Correct
  // recipients): the editor's own height, not the window's, decides; below 560 the pages hold 25%
  // so the field tools stay on screen.
  const [editorHeight, setEditorHeight] = useState(0);
  const short = editorHeight > 0 && editorHeight < 560;
  const compact = windowHeight < 700 || fontScale > 1.15 || short;
  // UAT 2026-12-08 (Android, Place at center) — the pages' fixed share could squeeze the panel so that "Place at
  // center" slid into the space kept for the phone's navigation buttons. The panel's fixed parts
  // (tool row, button, paddings and the bottom inset) are measured, and the pages give way to them.
  const [toolbarHeight, setToolbarHeight] = useState(0);
  const [toolRowHeight, setToolRowHeight] = useState(0);
  const [centerHeight, setCenterHeight] = useState(0);
  const [state, rawDispatch] = useReducer(editorReducer, undefined, () =>
    initialEditorState(initialFields, recipients[0]?.key ?? null),
  );
  const dispatch = useCallback((a: EditorAction) => rawDispatch(a), []);
  const [zoomIndex, setZoomIndex] = useState(0);
  const [assets, setAssets] = useState<Record<string, LoadedAsset | 'failed'>>({});
  const [gesture, setGesture] = useState(false);
  const pageTops = useRef(new Map<string, PageRef>());
  const scrollY = useRef(0);
  const viewport = useRef(0);
  const scrollRef = useRef<ScrollView>(null);
  const [visible, setVisible] = useState<{ docKey: string; page: number } | null>(null);
  const noFind = useMemo<readonly FindDoc[]>(() => [], []);
  // FIELD-PARITY-1 P2-4 — the suggestion request in flight and its spoken result.
  const [suggesting, setSuggesting] = useState(false);
  const [suggestNote, setSuggestNote] = useState('');
  const find = useFind(findDocs ?? noFind);

  // Load every document's bytes + page sizes (once per document).
  const requested = useRef(new Set<string>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    for (const d of documents) {
      if (requested.current.has(d.key)) continue;
      requested.current.add(d.key);
      loadAsset(d.key)
        .then((a) => mounted.current && setAssets((s) => ({ ...s, [d.key]: a })))
        .catch(() => mounted.current && setAssets((s) => ({ ...s, [d.key]: 'failed' })));
    }
  }, [documents, loadAsset]);

  // Report committed changes (not the initial load) to the draft.
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (!gesture) onFieldsChange(state.fields);
  }, [state.fields, gesture, onFieldsChange]);

  // Recipients edited on step 2 while the editor was open.
  const recipientKeys = recipients.map((r) => r.key).join('|');
  useEffect(() => {
    dispatch({
      type: 'recipientsChanged',
      recipientKeys: recipientKeys ? recipientKeys.split('|') : [],
    });
  }, [recipientKeys, dispatch]);

  // M-A14 — a tapped field is reported (stable dispatch for the field gestures).
  const fieldsRef = useRef(state.fields);
  const onFieldTapRef = useRef(selfSign?.onFieldTap);
  const onFieldTap = selfSign?.onFieldTap;
  useEffect(() => {
    fieldsRef.current = state.fields;
    onFieldTapRef.current = onFieldTap;
  }, [state.fields, onFieldTap]);
  const boxDispatch = useCallback(
    (a: EditorAction) => {
      dispatch(a);
      if (a.type === 'select' && a.key) {
        const f = fieldsRef.current.find((x) => x.key === a.key);
        if (f) onFieldTapRef.current?.(f);
      }
    },
    [dispatch],
  );

  const zoom = selfSign ? 1 : (ZOOM_LEVELS[zoomIndex] ?? 1);
  const baseWidth = selfSign ? Math.max(240, windowWidth) : Math.max(240, windowWidth - 32);
  const pageWidth = baseWidth * zoom;
  const colorOf = (key: string) =>
    recipientColor(
      Math.max(
        0,
        recipients.findIndex((r) => r.key === key),
      ),
    );
  const nameOf = (key: string) => recipients.find((r) => r.key === key)?.name ?? 'Unassigned';
  const counts = fieldCounts(state.fields);
  const selected = state.fields.find((f) => f.key === state.selected) ?? null;
  const active = recipients.find((r) => r.key === state.activeRecipient) ?? recipients[0] ?? null;

  const pageSizeOf = (docKey: string, page: number): PageSize | undefined => {
    const a = assets[docKey];
    return a && a !== 'failed' ? a.pages[page] : undefined;
  };

  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    scrollY.current = e.nativeEvent.contentOffset.y;
    const probe = scrollY.current + e.nativeEvent.layoutMeasurement.height / 3;
    let best: PageRef | null = null;
    for (const p of pageTops.current.values())
      if (p.y <= probe && (!best || p.y > best.y)) best = p;
    if (best && (best.docKey !== visible?.docKey || best.page !== visible?.page)) {
      setVisible({ docKey: best.docKey, page: best.page });
    }
  };

  // W1-C.1 — every loaded page in order, for "Page n of N" and the arrows.
  const allPages: { docKey: string; page: number; size: PageSize }[] = [];
  for (const d of documents) {
    const a = assets[d.key];
    if (a && a !== 'failed') a.pages.forEach((size, page) => allPages.push({ docKey: d.key, page, size }));
  }
  const currentIndex = Math.max(
    0,
    allPages.findIndex((p) => p.docKey === (visible?.docKey ?? documents[0]?.key) && p.page === (visible?.page ?? 0)),
  );
  const CANVAS_TOP = selfSign ? 0 : 16;
  const scrollToPage = (docKey: string, page: number, dy = 0) => {
    const top = pageTops.current.get(`${docKey}:${page}`);
    if (!top) return;
    setVisible({ docKey, page });
    scrollRef.current?.scrollTo({ y: Math.max(0, top.y + CANVAS_TOP + dy), animated: true });
  };
  const stepPage = (dir: 1 | -1) => {
    const target = allPages[currentIndex + dir];
    if (target) scrollToPage(target.docKey, target.page);
  };
  const showMatch = (m: ReturnType<typeof find.next>) => {
    if (!m) return;
    const size = pageSizeOf(m.docKey, m.page);
    const h = size ? scaleFor(size, pageWidth) * size.height : 0;
    scrollToPage(m.docKey, m.page, Math.max(0, (m.rects[0]?.y ?? 0) * h - 80));
  };
  const firstMatch = find.matches[0];
  const firstKey = firstMatch ? `${firstMatch.docKey}:${firstMatch.page}:${find.query}` : null;
  useEffect(() => {
    if (firstKey && firstMatch) showMatch(firstMatch);
    // Scroll once when the first match of a new query appears.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstKey]);

  const placeAtCenter = (tool?: AuthoringFieldType) => {
    const target = visible ?? (documents[0] ? { docKey: documents[0].key, page: 0 } : null);
    if (!target) return;
    const size = pageSizeOf(target.docKey, target.page);
    if (!size) return;
    if (tool) dispatch({ type: 'pickTool', tool });
    dispatch({
      type: 'placeAtCenter',
      key: randomId(),
      docKey: target.docKey,
      page: target.page,
      pageSize: size,
      scale: fieldScale,
    });
  };

  // FIELD-PARITY-1 P2-4 — suggestions.
  const ghosts = pendingEditorSuggestions(state);
  const canSuggest = !selfSign && (suggestDocs ?? []).some((d) => d.load !== null);
  const runSuggest = async () => {
    if (suggesting) return;
    setSuggesting(true);
    setSuggestNote('Looking for fields…');
    const all: EditorSuggestion[] = [];
    for (const d of suggestDocs ?? []) {
      const a = assets[d.docKey];
      if (!d.load || !a || a === 'failed') continue;
      try {
        all.push(...toEditorSuggestions(d.docKey, a.pages, await d.load()));
      } catch {
        // A document whose suggestions fail adds none.
      }
    }
    dispatch({ type: 'setSuggestions', suggestions: all });
    const n = pendingEditorSuggestions({ ...state, suggestions: all, dismissed: [] }).length;
    setSuggestNote(n === 0 ? 'No fields found to suggest.' : `${n} suggested field${n === 1 ? '' : 's'}. Tap one to add it.`);
    setSuggesting(false);
  };
  const acceptGhosts = (list: readonly EditorSuggestion[]) => {
    if (list.length === 0) return;
    dispatch({ type: 'acceptSuggestions', keys: list.map((g) => g.key), fieldKeys: list.map(() => randomId()) });
    setSuggestNote(`${list.length} field${list.length === 1 ? '' : 's'} added for ${firstName(active?.name ?? '')}.`);
  };
  const dismissGhosts = (list: readonly EditorSuggestion[]) => {
    if (list.length === 0) return;
    dispatch({ type: 'dismissSuggestions', keys: list.map((g) => g.key) });
    setSuggestNote(list.length === 1 ? 'Suggestion dismissed.' : `${list.length} suggestions dismissed.`);
  };
  const pageInView = visible ?? (documents[0] ? { docKey: documents[0].key, page: 0 } : null);
  const ghostsInView = pageInView ? ghosts.filter((g) => g.docKey === pageInView.docKey && g.page === pageInView.page) : [];
  const ghostLabel = (g: EditorSuggestion) =>
    `Suggested ${isAuthoringFieldType(g.type) ? `${FIELD_TYPE_SPECS[g.type].label.toLowerCase()} field` : 'field'} ${suggestionReasonText(g.reason)}, page ${g.page + 1}`;

  // M-A13 #3 — e.g. after adopting a signature that was picked as a tool.
  const placeId = placeRequest?.id ?? null;
  useEffect(() => {
    if (placeRequest) placeAtCenter(placeRequest.type);
    // Once per request id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placeId]);

  // M-A14 — Finish without a signature arms Signature (once per request id).
  const armId = selfSign?.armRequest?.id ?? null;
  useEffect(() => {
    const req = selfSign?.armRequest;
    if (req) dispatch({ type: 'pickTool', tool: req.type });
    // Once per request id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [armId]);

  // APP-SELFSIGN-PANEL-2 A1 — Save in the value editor closes it (once per request id), so the
  // tool row and Finish come back without a tap on the page (which would place a field).
  const deselectId = selfSign?.deselectRequest ?? null;
  useEffect(() => {
    if (deselectId !== null) dispatch({ type: 'select', key: null });
    // Once per request id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deselectId]);

  // M-A19 — every tool in one horizontally scrolling row (the Sign Document row), then the
  // FIELD-PARITY-1 P3 tools (Send flow only).
  const rowTools = sendTools(toolFieldTypes());

  const hint = state.tool
    ? `Tap the page to place ${FIELD_TYPE_SPECS[state.tool].noun} for ${firstName(active?.name ?? '')}`
    : 'Pick a field, then tap the page. Drag to move, use the corner to resize.';

  const text = { color: t.color.text, fontFamily: t.font.family };
  const secondary = { color: t.color.textSecondary, fontFamily: t.font.family };

  const canvas = (
    <ScrollView
      ref={scrollRef}
      testID="editor-canvas"
      onLayout={(e: LayoutChangeEvent) => (viewport.current = e.nativeEvent.layout.height)}
      style={[
        styles.fill,
        selfSign
          ? styles.canvasMin
          : {
              minHeight: canvasMinHeight({
                editorHeight,
                share: short ? 0.25 : compact ? 0.35 : 0.5,
                topHeight: toolbarHeight,
                panelFixedHeight: PANEL_PADDING_TOP + (selected ? 0 : toolRowHeight + centerHeight) + PANEL_GAP * 2 + 12 + bottomInset,
              }),
            },
        { backgroundColor: selfSign ? SELF_BACKDROP : t.color.documentBackdrop }]}
      contentContainerStyle={selfSign ? styles.selfCanvas : styles.canvas}
      scrollEnabled={!gesture}
      onScroll={onScroll}
      scrollEventThrottle={64}
    >
      <ScrollView
        horizontal
        scrollEnabled={!gesture && zoom > 1}
        contentContainerStyle={selfSign ? styles.selfHscroll : styles.hscroll}
      >
        <View style={selfSign ? styles.selfPages : styles.pages}>
          {documents.map((d) => {
            const a = assets[d.key];
            if (!a) {
              return (
                <View key={d.key} style={[styles.loading, { width: pageWidth }]}>
                  <ActivityIndicator
                    color={t.color.accent}
                    accessibilityLabel={`Loading ${d.title}`}
                  />
                </View>
              );
            }
            if (a === 'failed') {
              return (
                <View key={d.key} style={[styles.loading, { width: pageWidth }]}>
                  <Text
                    style={secondary}
                  >{`${d.title} couldn’t be shown. Check your connection and try again.`}</Text>
                </View>
              );
            }
            return a.pages.map((size, pi) => {
              const scale = scaleFor(size, pageWidth);
              const fields = state.fields.filter((f) => f.docKey === d.key && f.page === pi);
              const id = `${d.key}:${pi}`;
              return (
                <View
                  key={id}
                  onLayout={(e: LayoutChangeEvent) =>
                    pageTops.current.set(id, {
                      docKey: d.key,
                      page: pi,
                      y: e.nativeEvent.layout.y,
                    })
                  }
                >
                  <PdfPageView
                    base64={a.base64}
                    pageIndex={pi}
                    page={size}
                    width={pageWidth}
                    highlighted={state.tool !== null}
                    label={`${d.title}, page ${pi + 1} of ${a.pages.length}`}
                  >
                    <Pressable
                      style={StyleSheet.absoluteFill}
                      accessible={false}
                      importantForAccessibility="no"
                      onPress={(e) => {
                        if (state.tool) {
                          dispatch({
                            type: 'placeAt',
                            key: randomId(),
                            docKey: d.key,
                            page: pi,
                            pageSize: size,
                            center: screenToEditorPoint(
                              { x: e.nativeEvent.locationX, y: e.nativeEvent.locationY },
                              scale,
                            ),
                            scale: fieldScale,
                          });
                        } else dispatch({ type: 'select', key: null });
                      }}
                    />
                    <HighlightOverlay
                      rects={find.highlights(d.key, pi)}
                      width={pageWidth}
                      height={scale * size.height}
                    />
                    {selfSign
                      ? null
                      : ghosts
                          .filter((g) => g.docKey === d.key && g.page === pi)
                          .map((g) => (
                            <Pressable
                              key={`ghost-${g.key}`}
                              testID={`ghost-${g.key}`}
                              accessibilityRole="button"
                              accessibilityLabel={ghostLabel(g)}
                              accessibilityHint="Double tap to add it. Use the actions to dismiss it."
                              accessibilityActions={[
                                { name: 'activate', label: 'Add field' },
                                { name: 'dismiss', label: 'Dismiss suggestion' },
                              ]}
                              onAccessibilityAction={(e) => (e.nativeEvent.actionName === 'dismiss' ? dismissGhosts([g]) : acceptGhosts([g]))}
                              onPress={() => acceptGhosts([g])}
                              onLongPress={() => dismissGhosts([g])}
                              style={[
                                styles.ghost,
                                {
                                  left: g.x * scale,
                                  top: g.y * scale,
                                  width: g.width * scale,
                                  height: g.height * scale,
                                  borderColor: t.color.accent,
                                },
                              ]}
                            />
                          ))}
                    {(lockedFields ?? [])
                      .filter((l) => l.docKey === d.key && l.page === pi)
                      .map((l) => {
                        const b = wireToEditor(l, size);
                        const label = isAuthoringFieldType(l.type) ? FIELD_TYPE_SPECS[l.type].label : 'Field';
                        return (
                          <View
                            key={`locked-${l.key}`}
                            testID={`locked-field-${l.key}`}
                            pointerEvents="none"
                            accessible
                            accessibilityLabel={`${label} field, already placed, can’t be changed`}
                            style={[
                              styles.locked,
                              {
                                left: b.x * scale,
                                top: b.y * scale,
                                width: b.width * scale,
                                height: b.height * scale,
                                borderColor: t.color.textTertiary,
                              },
                            ]}
                          >
                            <Text numberOfLines={1} style={[secondary, styles.lockedText]}>
                              {label}
                            </Text>
                          </View>
                        );
                      })}
                    {fields.map((f) => (
                      <FieldBox
                        fill={fillFor ? fillFor(f) : null}
                        key={f.key}
                        field={f}
                        page={size}
                        scale={scale}
                        color={colorOf(f.recipientKey)}
                        selected={f.key === state.selected}
                        accessibilityLabel={fieldAccessibilityLabel(f, nameOf(f.recipientKey))}
                        dispatch={selfSign ? boxDispatch : dispatch}
                        onGesture={setGesture}
                        look={selfSign ? 'self' : 'send'}
                      />
                    ))}
                  </PdfPageView>
                </View>
              );
            });
          })}
        </View>
      </ScrollView>
    </ScrollView>
  );

  if (selfSign) {
    return (
      <SelfSignLayout
        chrome={selfSign}
        canvas={canvas}
        find={find}
        findEnabled={!!findDocs}
        tool={state.tool}
        extra={selected && renderSelectionExtra ? renderSelectionExtra(selected) : null}
        page={allPages.length > 0 ? pageLabel(currentIndex + 1, allPages.length) : null}
        canPrev={currentIndex > 0}
        canNext={currentIndex < allPages.length - 1}
        onPrev={() => stepPage(-1)}
        onNext={() => stepPage(1)}
        onShowMatch={(m) => {
          find.hide();
          showMatch(m);
        }}
        onPickTool={(type) => {
          if (state.tool !== type && onPickTool && !onPickTool(type)) return;
          dispatch({ type: 'pickTool', tool: state.tool === type ? null : type });
        }}
        onPlaceAtCenter={() => placeAtCenter()}
        bottomInset={bottomInset}
      />
    );
  }

  return (
    <View style={styles.fill} onLayout={(e: LayoutChangeEvent) => setEditorHeight(e.nativeEvent.layout.height)}>
      {/* Toolbar */}
      <View
        onLayout={(e: LayoutChangeEvent) => setToolbarHeight(e.nativeEvent.layout.height)}
        style={[
          styles.toolbar,
          { borderBottomColor: t.color.separator, backgroundColor: t.color.surface },
        ]}
      >
        {hideRecipients ? null : (
        <View style={styles.chips} accessibilityRole="tablist">
          {recipients.map((r, i) => {
            const on = r.key === state.activeRecipient;
            const c = recipientColor(i);
            return (
              <Pressable
                key={r.key}
                onPress={() => dispatch({ type: 'setRecipient', recipientKey: r.key })}
                accessibilityRole="tab"
                accessibilityState={{ selected: on }}
                accessibilityLabel={`${r.name}, ${counts.get(r.key) ?? 0} fields`}
                style={[
                  styles.chip,
                  { minHeight: t.size.minTouch, borderColor: on ? c : t.color.separator },
                  on ? { backgroundColor: `${c}1A` } : null,
                ]}
              >
                <View style={[styles.dot, { backgroundColor: c }]} />
                <Text style={[text, styles.chipText]}>{firstName(r.name)}</Text>
                <Text style={[secondary, styles.chipText]}>{counts.get(r.key) ?? 0}</Text>
              </Pressable>
            );
          })}
        </View>
        )}
        <View style={styles.toolbarRow}>
          {allPages.length > 0 ? (
            <PageNavigator
              current={currentIndex + 1}
              total={allPages.length}
              onPrev={() => stepPage(-1)}
              onNext={() => stepPage(1)}
            />
          ) : null}
          {findDocs ? (
            <Button
              testID="editor-find"
              title="Find"
              variant="text"
              accessibilityHint="Searches the text of the documents"
              onPress={() => (find.open ? find.close() : find.show())}
            />
          ) : null}
          {canSuggest ? (
            <Button
              testID="editor-suggest"
              title={suggesting ? 'Looking…' : 'Find fields'}
              variant="text"
              disabled={suggesting}
              accessibilityHint="Finds signature lines, labels, boxes and check boxes in the uploaded documents"
              onPress={() => void runSuggest()}
            />
          ) : null}
          {toolbarExtra}
        </View>
        <View style={styles.toolbarRow}>
          <Button
            title="Undo"
            variant="text"
            onPress={() => dispatch({ type: 'undo' })}
            disabled={state.undo.length === 0}
            accessibilityHint="Undoes the last change to the fields"
          />
          <View style={styles.zoom}>
            <Button
              title="−"
              variant="text"
              accessibilityLabel="Zoom out"
              disabled={zoomIndex === 0}
              onPress={() => setZoomIndex((z) => Math.max(0, z - 1))}
            />
            <Text
              style={[text, styles.zoomText]}
              accessibilityLabel={zoomLabel(zoom).accessibility}
            >
              {zoomLabel(zoom).text}
            </Text>
            <Button
              title="+"
              variant="text"
              accessibilityLabel="Zoom in"
              disabled={zoomIndex === ZOOM_LEVELS.length - 1}
              onPress={() => setZoomIndex((z) => Math.min(ZOOM_LEVELS.length - 1, z + 1))}
            />
          </View>
        </View>
      </View>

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

      {canvas}

      {/* Bottom panel: at most 40% of the editor, scrolling (M-A13 #2). */}
      <View
        testID="editor-panel"
        style={[
          styles.panel,
          {
            backgroundColor: t.color.surface,
            borderTopColor: t.color.separator,
            paddingBottom: 12 + bottomInset,
          },
        ]}
      >
        {/* Android field test 2026-11-24 — the field tools are pinned at the top of the panel,
            above the scrolling hint / suggestions / notices, as in Sign a document: on a short
            screen they were scrolled below the panel's fold and needed a swipe up. */}
        {selected ? null : (
          <View style={styles.noShrink} onLayout={(e: LayoutChangeEvent) => setToolRowHeight(e.nativeEvent.layout.height)}>
          <ToolRow
            tools={rowTools}
            tool={state.tool}
            disabled={recipients.length === 0}
            testID="send-tools"
            onPick={(type) => {
              if (state.tool !== type && onPickTool && !onPickTool(type)) return;
              dispatch({ type: 'pickTool', tool: state.tool === type ? null : type });
            }}
          />
          </View>
        )}
        <ScrollView
          testID="editor-panel-scroll"
          style={styles.panelScroll}
          contentContainerStyle={styles.panelBody}
          keyboardShouldPersistTaps="handled"
        >
          {state.conditionsCleared > 0 ? (
            <View testID="condition-notice" accessibilityRole="alert" style={styles.row}>
              <Text style={[secondary, styles.grow]}>{conditionsClearedText(state.conditionsCleared)}</Text>
              <Button testID="condition-notice-dismiss" title="OK" variant="text" onPress={() => dispatch({ type: 'dismissConditionNotice' })} />
            </View>
          ) : null}
          {selected ? (
            <SelectionPanel
              key={selected.key}
              field={selected}
              fields={state.fields}
              recipients={recipients}
              color={colorOf(selected.recipientKey)}
              signerName={nameOf(selected.recipientKey)}
              pageSize={pageSizeOf(selected.docKey, selected.page)}
              dispatch={dispatch}
              senderFilledEnabled={senderFilledEnabled}
              extra={renderSelectionExtra ? renderSelectionExtra(selected) : null}
            />
          ) : (
            <>
              {suggestNote !== '' || ghosts.length > 0 ? (
                <View testID="editor-suggestions" style={styles.suggestions}>
                  <Text testID="editor-suggest-note" style={[secondary, styles.hint]} accessibilityLiveRegion="polite">
                    {ghosts.length > 0
                      ? `${ghosts.length} suggested field${ghosts.length === 1 ? '' : 's'} (dashed). Tap one to add it for ${firstName(active?.name ?? '')}; press and hold to dismiss it.`
                      : suggestNote}
                  </Text>
                  {ghosts.length > 0 ? (
                    <View style={styles.suggestActions}>
                      <Button testID="suggest-accept-page" title="Accept this page" variant="secondary" disabled={ghostsInView.length === 0 || active === null} onPress={() => acceptGhosts(ghostsInView)} />
                      <Button testID="suggest-accept-all" title={`Accept all (${ghosts.length})`} variant="secondary" disabled={active === null} onPress={() => acceptGhosts(ghosts)} />
                      <Button testID="suggest-dismiss-all" title="Dismiss all" variant="text" onPress={() => dismissGhosts(ghosts)} />
                    </View>
                  ) : null}
                </View>
              ) : null}
              <Text style={[secondary, styles.hint]} accessibilityLiveRegion="polite">
                {hint}
              </Text>
            </>
          )}
        </ScrollView>
        {/* Pinned below the scrolling tools, so it is never scrolled or inset away. */}
        {selected ? null : (
          <View style={styles.noShrink} onLayout={(e: LayoutChangeEvent) => setCenterHeight(e.nativeEvent.layout.height)}>
            <Button
              title="Place at center"
              variant="secondary"
              disabled={state.tool === null}
              accessibilityHint="Places the picked field in the middle of the page in view"
              onPress={() => placeAtCenter()}
            />
          </View>
        )}
      </View>
    </View>
  );
}

function SelfGlyph({ d, color, size = 22, width = 1.8 }: { d: string; color: string; size?: number; width?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round">
      <Path d={d} />
    </Svg>
  );
}

const ICON_SEARCH = 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-3.5-3.5';

const PANEL_PADDING_TOP = 10;
const PANEL_GAP = 10;

/**
 * UAT 2026-12-08 (Place at center) — the pages' minimum height: their usual share of the editor, lowered as far as
 * 25% so the panel's fixed parts (tool row, "Place at center", paddings and the phone's bottom
 * inset) always fit whole above the navigation buttons. Unmeasured, the usual share as a percentage.
 */
export function canvasMinHeight(m: { editorHeight: number; share: number; topHeight: number; panelFixedHeight: number }): number | `${number}%` {
  if (m.editorHeight <= 0) return `${Math.round(m.share * 100)}%`;
  const usual = m.editorHeight * m.share;
  const room = m.editorHeight - m.topHeight - m.panelFixedHeight;
  return Math.max(m.editorHeight * 0.25, Math.min(usual, room));
}

/** M-A14 §1 item 4 — the Sign Document chrome around the shared canvas. */
function SelfSignLayout({
  chrome,
  canvas,
  find,
  findEnabled,
  tool,
  extra,
  page,
  canPrev,
  canNext,
  onPrev,
  onNext,
  onShowMatch,
  onPickTool,
  onPlaceAtCenter,
  bottomInset,
}: {
  readonly chrome: SelfSignChrome;
  readonly canvas: ReactNode;
  readonly find: ReturnType<typeof useFind>;
  readonly findEnabled: boolean;
  readonly tool: AuthoringFieldType | null;
  readonly extra: ReactNode;
  readonly page: string | null;
  readonly canPrev: boolean;
  readonly canNext: boolean;
  readonly onPrev: () => void;
  readonly onNext: () => void;
  readonly onShowMatch: (m: ReturnType<typeof useFind>['matches'][number]) => void;
  readonly onPickTool: (type: AuthoringFieldType) => void;
  readonly onPlaceAtCenter: () => void;
  readonly bottomInset: number;
}) {
  const t = useTheme();
  const font = { fontFamily: t.font.family };
  // FIELD-PARITY-2 A-1 — Sign a document offers the Phase 3 tools too (the same row as Send).
  const tools = sendTools(toolFieldTypes());
  const armed = tools.find((x) => x.type === tool) ?? null;
  // Keyboard-aware Find sheet (M-A13 #5): lifted by whatever of the keyboard is not
  // already absorbed by a resized window or covered by the tool sheet.
  // The field-value input in the tool sheet is lifted the same way.
  const keyboard = useKeyboardHeight(true);
  const [sheetHeight, setSheetHeight] = useState(0);
  const [heights, setHeights] = useState({ full: 0, current: 0 });
  const resizedBy = Math.max(0, heights.full - heights.current);
  const findBottom = Math.max(0, keyboard - resizedBy - sheetHeight);
  const sheetLift = find.open ? 0 : Math.max(0, keyboard - resizedBy - bottomInset);
  // APP-SELFSIGN-PANEL-1 / -2 (UAT date picker) — the selected field's value editor scrolls inside
  // the room actually left (measured: the editor, the banner/toolbar above, the canvas minimum
  // and the panel's fixed parts), so a tall editor (the DATE month grid and its Save) never pushes
  // the panel past the screen or under the navigation bar; the tools, page controls and Finish
  // stay visible. While a value editor is open the canvas may shrink to 25% (P2-1).
  const { height: windowHeight } = useWindowDimensions();
  const editing = extra !== null && extra !== undefined && extra !== false;
  const [topHeight, setTopHeight] = useState(0);
  const [panelHeight, setPanelHeight] = useState(0);
  const [extraHeight, setExtraHeight] = useState(0);
  const extraMax = selfExtraMaxHeight({
    editorHeight: heights.current,
    topHeight,
    panelFixedHeight: Math.max(0, panelHeight - (editing ? extraHeight : 0)),
    canvasMinShare: editing ? SELF_CANVAS_MIN_EDITING : SELF_CANVAS_MIN,
    windowHeight,
  });
  return (
    <View
      style={styles.fill}
      testID="self-editor"
      onLayout={(e) => {
        const h = e.nativeEvent.layout.height;
        setHeights((x) => ({ full: Math.max(x.full, h), current: h }));
      }}
    >
      <View onLayout={(e) => setTopHeight(e.nativeEvent.layout.height)}>
      {chrome.banner ?? (
        <View style={styles.selfToolbar}>
          {findEnabled ? (
            <Pressable
              testID="editor-find"
              onPress={() => (find.open ? find.close() : find.show())}
              accessibilityRole="button"
              accessibilityLabel="Find in document"
              accessibilityState={{ expanded: find.open }}
              style={[styles.selfFindBtn, { backgroundColor: find.open ? '#1B1037' : 'transparent' }]}
            >
              <SelfGlyph d={ICON_SEARCH} color={find.open ? '#FFFFFF' : SELF_INK} size={22} width={2.2} />
            </Pressable>
          ) : null}
        </View>
      )}
      </View>
      <View style={[styles.fill, editing ? styles.canvasMinEditing : styles.canvasMin]}>
        {canvas}
        {page && !find.open ? (
          <Text
            testID="self-page-label"
            pointerEvents="none"
            accessibilityLiveRegion="polite"
            style={[styles.selfPageLabel, font, { bottom: SELF_SHEET_OVERLAP + 4 }]}
          >
            {page}
          </Text>
        ) : null}
        {find.open ? <FindSheet find={find} bottom={SELF_SHEET_OVERLAP + findBottom} onGo={onShowMatch} /> : null}
      </View>
      <View
        testID="editor-panel"
        onLayout={(e) => {
          setSheetHeight(e.nativeEvent.layout.height - SELF_SHEET_OVERLAP - sheetLift);
          setPanelHeight(e.nativeEvent.layout.height);
        }}
        style={[styles.selfSheet, { paddingBottom: 12 + bottomInset + sheetLift }]}
      >
        <View style={styles.selfHandle} />
        {extra ? (
          <ScrollView
            testID="self-selection"
            // UAT 2026-12-02 (vc27, small phone + suggestions banner) — the value editor is the ONE
            // part of the sheet that gives way: capped by the measured room (extraMax) AND allowed to
            // shrink by the layout itself, so a measurement that comes out too large can never push
            // the tool row, Finish or the navigation bar inset off the screen.
            style={[styles.selfExtraArea, { maxHeight: extraMax }]}
            onLayout={(e) => setExtraHeight(e.nativeEvent.layout.height)}
            contentContainerStyle={styles.selfExtra}
            keyboardShouldPersistTaps="handled"
            nestedScrollEnabled
          >
            {extra}
          </ScrollView>
        ) : null}
        <View testID="self-tools-row" style={styles.noShrink}>
          <ToolRow tools={tools} tool={tool} testID="self-tools" testPrefix="self-tool" onPick={onPickTool} />
        </View>
        {armed ? (
          <View style={styles.selfHintRow}>
            <Text testID="self-hint" accessibilityLiveRegion="polite" style={[styles.selfHint, font]}>
              {`Tap the document where the ${armed.label.toLowerCase()} goes`}
            </Text>
            <Pressable
              testID="self-place-center"
              onPress={onPlaceAtCenter}
              accessibilityRole="button"
              accessibilityHint="Places the picked field in the middle of the page in view"
              hitSlop={8}
            >
              <Text style={[styles.selfCenter, font, { color: t.color.accent }]}>Place at center</Text>
            </Pressable>
          </View>
        ) : null}
        <View testID="self-actions" style={styles.selfActions}>
          <Pressable
            testID="self-page-prev"
            onPress={onPrev}
            disabled={!canPrev}
            accessibilityRole="button"
            accessibilityLabel="Previous page"
            accessibilityState={{ disabled: !canPrev }}
            style={styles.selfPageBtn}
          >
            <SelfGlyph d={ICON_UP} color={SELF_INK} size={22} width={2.4} />
          </Pressable>
          <Pressable
            testID="self-page-next"
            onPress={onNext}
            disabled={!canNext}
            accessibilityRole="button"
            accessibilityLabel="Next page"
            accessibilityState={{ disabled: !canNext }}
            style={styles.selfPageBtn}
          >
            <SelfGlyph d={ICON_DOWN} color={SELF_INK} size={22} width={2.4} />
          </Pressable>
          <View style={styles.fill} />
          <Pressable
            testID="self-finish"
            onPress={chrome.onFinish}
            disabled={chrome.finishDisabled}
            accessibilityRole="button"
            accessibilityLabel="Finish"
            accessibilityState={{ disabled: !!chrome.finishDisabled }}
            style={[styles.selfFinish, { opacity: chrome.finishDisabled ? 0.4 : 1 }]}
          >
            <Text style={[styles.selfFinishText, font]}>Finish</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

/**
 * M-A14 R-6 / M-A19 — the tool row: one horizontally scrolling row of round icon tools with
 * a label under each (Sign Document and, since M-A19, the Send flow).
 */
function ToolRow({
  tools,
  tool,
  disabled = false,
  testID,
  testPrefix = 'tool',
  onPick,
}: {
  readonly tools: ReturnType<typeof selfSignTools>;
  readonly tool: AuthoringFieldType | null;
  readonly disabled?: boolean;
  readonly testID: string;
  readonly testPrefix?: string;
  readonly onPick: (type: AuthoringFieldType) => void;
}) {
  const t = useTheme();
  const font = { fontFamily: t.font.family };
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      // Never squeezed below its own height (a ScrollView shrinks by default): when the panel is
      // short, the hint area below gives way instead (Android field test 2026-11-25).
      style={styles.noShrink}
      contentContainerStyle={styles.selfTools}
      testID={testID}
    >
      {tools.map((x) => {
        const on = tool === x.type;
        return (
          <Pressable
            key={x.type}
            testID={`${testPrefix}-${x.type}`}
            onPress={() => onPick(x.type)}
            disabled={disabled}
            accessibilityRole="button"
            accessibilityLabel={`${x.label} field`}
            accessibilityState={{ selected: on, disabled }}
            style={[styles.selfTool, { opacity: disabled ? 0.42 : 1 }]}
          >
            <View
              style={[
                styles.selfToolCircle,
                { backgroundColor: on ? SELF_INK : SELF_TOOL_CIRCLE },
                on ? styles.selfToolRing : null,
              ]}
            >
              <SelfGlyph d={x.icon} color={on ? '#FFFFFF' : SELF_INK} />
            </View>
            <Text numberOfLines={1} style={[styles.selfToolLabel, font]}>
              {x.label}
            </Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

function SelectionPanel({
  field,
  fields,
  recipients,
  color,
  signerName,
  pageSize,
  dispatch,
  senderFilledEnabled,
  extra,
}: {
  readonly field: EditorField;
  readonly fields: readonly EditorField[];
  readonly recipients: readonly EditorRecipient[];
  readonly color: string;
  readonly signerName: string;
  readonly pageSize: PageSize | undefined;
  readonly dispatch: (a: EditorAction) => void;
  readonly senderFilledEnabled: boolean;
  readonly extra?: ReactNode;
}) {
  const t = useTheme();
  const keys = recipients.map((r) => r.key);
  const i = keys.indexOf(field.recipientKey);
  const next = recipients[(i + 1) % Math.max(1, recipients.length)];
  const nudge = (dx: number, dy: number) =>
    pageSize && dispatch({ type: 'nudge', key: field.key, dx, dy, pageSize });
  const grow = (dw: number, dh: number) =>
    pageSize && dispatch({ type: 'grow', key: field.key, dw, dh, pageSize });
  const n = NUDGE_POINTS;
  const [settingsOpen, setSettingsOpen] = useState(false);
  // FIELD-PARITY-1 P3 §6.2 — every type with a setting (the catalog) has the settings sheet.
  const configurable = hasSettings(field.type, senderFilledEnabled);
  const settingsTitle =
    field.type === 'SIGNER_NAME' ? 'Name settings' : field.type === 'CHECKBOX' ? 'Checkbox settings' : 'Field settings';
  return (
    <View style={styles.panelBody}>
      <View style={styles.selHeader}>
        <View style={[styles.selDot, { backgroundColor: color }]} />
        <Text
          accessibilityRole="header"
          style={[styles.selTitle, { color: t.color.text, fontFamily: t.font.family }]}
          numberOfLines={2}
        >
          {`${FIELD_TYPE_SPECS[field.type].label} · ${signerName}`}
        </Text>
        <Button
          title="Done"
          variant="text"
          onPress={() => dispatch({ type: 'select', key: null })}
        />
      </View>
      {extra}
      <View style={styles.row}>
        <Button
          style={styles.grow}
          variant="secondary"
          title={recipients.length > 1 ? `Assign to ${firstName(next?.name ?? '')}` : 'One signer'}
          disabled={recipients.length < 2}
          onPress={() => dispatch({ type: 'reassign', key: field.key, recipientKeys: keys })}
        />
        <Button
          style={styles.grow}
          variant="secondary"
          title={field.required ? 'Required ✓' : 'Optional'}
          accessibilityLabel={field.required ? 'Required' : 'Optional'}
          accessibilityHint="Switches between required and optional"
          onPress={() => dispatch({ type: 'toggleRequired', key: field.key })}
        />
      </View>
      {configurable ? (
        <Button testID="field-settings-open" variant="secondary" title={settingsTitle} onPress={() => setSettingsOpen(true)} />
      ) : null}
      {configurable ? (
        <Sheet
          visible={settingsOpen}
          onClose={() => setSettingsOpen(false)}
          title={field.type === 'SIGNER_NAME' ? 'Name' : field.type === 'CHECKBOX' ? 'Checkbox' : FIELD_TYPE_SPECS[field.type].label}
        >
          {field.type === 'SIGNER_NAME' ? <NameSettings field={field} dispatch={dispatch} /> : null}
          {field.type === 'CHECKBOX' ? <CheckboxSettings field={field} fields={fields} dispatch={dispatch} /> : null}
          {field.type === 'RADIO' ? <RadioSettings field={field} fields={fields} pageSize={pageSize} dispatch={dispatch} /> : null}
          <GeneralSettings field={field} senderFilledEnabled={senderFilledEnabled} dispatch={dispatch} />
          {/* FIELD-PARITY-2 B-7 — the Send flow's editor only (self-sign never shows this panel). */}
          {editableSettings(field.type, senderFilledEnabled).includes('condition') ? <ConditionSettings field={field} fields={fields} dispatch={dispatch} /> : null}
          <Button title="Done" onPress={() => setSettingsOpen(false)} />
        </Sheet>
      ) : null}
      <View style={styles.row} accessibilityLabel="Move">
        <Button
          style={styles.grow}
          variant="text"
          title="←"
          accessibilityLabel="Move left"
          onPress={() => nudge(-n, 0)}
        />
        <Button
          style={styles.grow}
          variant="text"
          title="↑"
          accessibilityLabel="Move up"
          onPress={() => nudge(0, -n)}
        />
        <Button
          style={styles.grow}
          variant="text"
          title="↓"
          accessibilityLabel="Move down"
          onPress={() => nudge(0, n)}
        />
        <Button
          style={styles.grow}
          variant="text"
          title="→"
          accessibilityLabel="Move right"
          onPress={() => nudge(n, 0)}
        />
      </View>
      <View style={styles.row} accessibilityLabel="Resize">
        <Button style={styles.grow} variant="text" title="Narrower" onPress={() => grow(-n, 0)} />
        <Button style={styles.grow} variant="text" title="Wider" onPress={() => grow(n, 0)} />
        <Button style={styles.grow} variant="text" title="Shorter" onPress={() => grow(0, -n)} />
        <Button style={styles.grow} variant="text" title="Taller" onPress={() => grow(0, n)} />
      </View>
    </View>
  );
}

function Choice({
  title,
  selected,
  onPress,
  testID,
}: {
  readonly title: string;
  readonly selected: boolean;
  readonly onPress: () => void;
  readonly testID?: string;
}) {
  const t = useTheme();
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      accessibilityRole="radio"
      accessibilityState={{ selected }}
      style={[
        styles.tool,
        {
          minHeight: t.size.minTouch,
          borderColor: selected ? t.color.accent : t.color.separator,
          borderWidth: selected ? 1.5 : 1,
          backgroundColor: selected ? t.color.tint : t.color.surface,
        },
      ]}
    >
      <Text
        style={{
          color: selected ? t.color.onTint : t.color.text,
          fontFamily: t.font.family,
          fontSize: 15,
        }}
      >
        {title}
      </Text>
    </Pressable>
  );
}

/** M-A6 §2.2 — the sender picks who supplies the name; never the value itself. */
function NameSettings({
  field,
  dispatch,
}: {
  readonly field: EditorField;
  readonly dispatch: (a: EditorAction) => void;
}) {
  const t = useTheme();
  const mode = field.nameMode ?? 'SIGNER_PROFILE';
  return (
    <View style={styles.panelBody} accessibilityRole="radiogroup">
      <Choice
        testID="name-mode-profile"
        title="Signer’s name on the envelope"
        selected={mode === 'SIGNER_PROFILE'}
        onPress={() => dispatch({ type: 'setNameMode', key: field.key, mode: 'SIGNER_PROFILE' })}
      />
      <Choice
        testID="name-mode-entered"
        title="Signer types their name"
        selected={mode === 'SIGNER_ENTERED'}
        onPress={() => dispatch({ type: 'setNameMode', key: field.key, mode: 'SIGNER_ENTERED' })}
      />
      <Text style={{ color: t.color.textSecondary, fontFamily: t.font.family, fontSize: 14 }}>
        {mode === 'SIGNER_PROFILE'
          ? 'Aramo Sign fills in the recipient’s name. Nobody can change it.'
          : 'The signer enters their name when they sign.'}
      </Text>
    </View>
  );
}

/** M-A6 §2.3 — caption, group, group rule and minimum. */
function CheckboxSettings({
  field,
  fields,
  dispatch,
}: {
  readonly field: EditorField;
  readonly fields: readonly EditorField[];
  readonly dispatch: (a: EditorAction) => void;
}) {
  const t = useTheme();
  const [label, setLabel] = useState(field.label ?? '');
  const groups = [
    ...new Set(
      fields
        .filter(
          (f) =>
            f.type === 'CHECKBOX' &&
            f.recipientKey === field.recipientKey &&
            typeof f.groupKey === 'string',
        )
        .map((f) => f.groupKey as string),
    ),
  ];
  const size = groupMembers(fields, field.groupKey).length;
  const min = field.minSelected ?? 1;
  const secondary = { color: t.color.textSecondary, fontFamily: t.font.family, fontSize: 14 };
  return (
    <View style={styles.panelBody}>
      <Text style={secondary}>Label</Text>
      <TextInput
        testID="checkbox-label"
        value={label}
        onChangeText={setLabel}
        onEndEditing={() => dispatch({ type: 'setLabel', key: field.key, label })}
        onSubmitEditing={() => dispatch({ type: 'setLabel', key: field.key, label })}
        accessibilityLabel="Checkbox label"
        maxLength={MAX_LABEL}
        style={[
          styles.input,
          { borderColor: t.color.separator, color: t.color.text, backgroundColor: t.color.surface },
        ]}
      />
      <Text style={secondary}>Group</Text>
      <View style={styles.tools} accessibilityRole="radiogroup">
        <Choice
          title="No group"
          selected={!field.groupKey}
          onPress={() => dispatch({ type: 'setGroup', key: field.key, groupKey: null })}
        />
        {groups.map((g, i) => (
          <Choice
            key={g}
            title={`Group ${i + 1}`}
            selected={field.groupKey === g}
            onPress={() => dispatch({ type: 'setGroup', key: field.key, groupKey: g })}
          />
        ))}
        <Choice
          testID="checkbox-new-group"
          title="New group"
          selected={false}
          onPress={() =>
            dispatch({ type: 'setGroup', key: field.key, groupKey: nextGroupKey(fields) })
          }
        />
      </View>
      {field.groupKey ? (
        <>
          <View style={styles.tools} accessibilityRole="radiogroup">
            <Choice
              title="Select one"
              selected={field.groupRule === 'SELECT_ONE'}
              onPress={() => dispatch({ type: 'setGroupRule', key: field.key, rule: 'SELECT_ONE' })}
            />
            <Choice
              title="Select any"
              selected={field.groupRule !== 'SELECT_ONE'}
              onPress={() => dispatch({ type: 'setGroupRule', key: field.key, rule: 'SELECT_ANY' })}
            />
          </View>
          {field.groupRule !== 'SELECT_ONE' ? (
            <View style={styles.selHeader}>
              <Button
                title="−"
                variant="text"
                accessibilityLabel="Fewer required"
                disabled={min <= 1}
                onPress={() => dispatch({ type: 'setMinSelected', key: field.key, min: min - 1 })}
              />
              <Text
                style={[secondary, styles.grow]}
              >{`At least ${min} of ${size} checked when required`}</Text>
              <Button
                title="+"
                variant="text"
                accessibilityLabel="More required"
                disabled={min >= size}
                onPress={() => dispatch({ type: 'setMinSelected', key: field.key, min: min + 1 })}
              />
            </View>
          ) : (
            <Text style={secondary}>The signer checks exactly one box in this group.</Text>
          )}
        </>
      ) : null}
    </View>
  );
}

/** APP-SELFSIGN-PANEL-1 — the share of the window the self-sign value editor may take. */
export const SELF_EXTRA_MAX_SHARE = 0.4;
/** APP-SELFSIGN-PANEL-2 — the canvas minimum (share of the editor) normally and while a value editor is open. */
export const SELF_CANVAS_MIN = 0.5;
export const SELF_CANVAS_MIN_EDITING = 0.25;
/** The value editor's floor (a usable editor even on the smallest screen). */
export const SELF_EXTRA_MIN = 120;

/**
 * APP-SELFSIGN-PANEL-2 P2-2 — the value editor's maximum height: the room the measured layout
 * leaves it (the editor height, minus the banner/toolbar above, the canvas minimum and the
 * panel's fixed parts, plus the panel's overlap onto the canvas), never below a usable floor and
 * never more than the old window share. Before the first measure, a conservative quarter of the
 * window. Pure.
 */
export function selfExtraMaxHeight(m: {
  readonly editorHeight: number;
  readonly topHeight: number;
  readonly panelFixedHeight: number;
  readonly canvasMinShare: number;
  readonly windowHeight: number;
}): number {
  if (m.editorHeight <= 0) return Math.round(m.windowHeight * 0.25);
  const room = m.editorHeight - m.topHeight - m.editorHeight * m.canvasMinShare + SELF_SHEET_OVERLAP - m.panelFixedHeight;
  return Math.max(SELF_EXTRA_MIN, Math.min(Math.round(room), Math.round(m.windowHeight * SELF_EXTRA_MAX_SHARE)));
}

const styles = StyleSheet.create({
  input: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, minHeight: 44, fontSize: 16 },
  fill: { flex: 1 },
  toolbar: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    borderRadius: 18,
    borderWidth: 1.5,
  },
  chipText: { fontSize: 14 },
  dot: { width: 10, height: 10, borderRadius: 5 },
  toolbarRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
  },
  zoom: { flexDirection: 'row', alignItems: 'center' },
  zoomText: { minWidth: 48, textAlign: 'center', fontSize: 15 },
  canvas: { paddingVertical: 16 },
  canvasMin: { minHeight: '50%' },
  canvasMinEditing: { minHeight: '25%' },
  noShrink: { flexGrow: 0, flexShrink: 0 },
  hscroll: { flexGrow: 1, justifyContent: 'center', paddingHorizontal: 16 },
  pages: { gap: 12 },
  loading: { height: 240, alignItems: 'center', justifyContent: 'center', padding: 24 },
  panel: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingTop: PANEL_PADDING_TOP,
    maxHeight: '40%',
    // UAT AP-241 retest — the canvas keeps at least 50% and the chips / page / zoom rows sit
    // above it, so on a shorter screen the panel must shrink to what is left (its tools
    // scroll inside). Without it the panel ran off the screen: "More fields" sat on the
    // system bar and "Place at center" was cut off.
    flexShrink: 1,
    gap: PANEL_GAP,
  },
  panelScroll: { flexGrow: 0, flexShrink: 1 },
  panelBody: { gap: 10 },
  hint: { fontSize: 14, lineHeight: 19 },
  // FIELD-PARITY-1 P2-4 — a suggested field: dashed, under the placed fields.
  ghost: { position: 'absolute', borderWidth: 1.5, borderStyle: 'dashed', borderRadius: 3, backgroundColor: 'rgba(36,71,216,0.06)' },
  // SIGN-CORRECT-1 A1-2 — a field already on the envelope (read-only, correction mode).
  locked: { position: 'absolute', borderWidth: 1, borderStyle: 'dashed', borderRadius: 3, backgroundColor: 'rgba(120,120,128,0.10)', justifyContent: 'center', paddingHorizontal: 2 },
  lockedText: { fontSize: 10 },
  suggestions: { gap: 8, marginBottom: 8 },
  suggestActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  tools: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  tool: {
    flexBasis: '47%',
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 10,
  },
  selHeader: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  selDot: { width: 12, height: 12, borderRadius: 6 },
  selTitle: { flex: 1, fontSize: 15, fontWeight: '600' },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  grow: { flexGrow: 1 },
  // M-A14 Sign Document
  selfCanvas: { paddingBottom: SELF_SHEET_OVERLAP + 28 },
  selfHscroll: { flexGrow: 1, justifyContent: 'center' },
  selfPages: { gap: 10 },
  selfToolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 8,
    paddingHorizontal: 16,
    backgroundColor: SELF_BACKDROP,
    borderBottomWidth: 1,
    borderBottomColor: '#E3E5EB',
    minHeight: 57,
  },
  selfFindBtn: { width: 40, height: 40, borderRadius: 6, alignItems: 'center', justifyContent: 'center' },
  selfPageLabel: { position: 'absolute', left: 0, right: 0, textAlign: 'center', fontSize: 11, color: '#8A949C' },
  selfSheet: {
    // The sheet may shrink (only its value editor does); the canvas keeps its minimum.
    flexShrink: 1,
    marginTop: -SELF_SHEET_OVERLAP,
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 26,
    borderTopRightRadius: 26,
    paddingTop: 10,
    shadowColor: SELF_INK,
    shadowOpacity: 0.12,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: -6 },
    elevation: 16,
    zIndex: 8,
  },
  selfHandle: { width: 40, height: 4, borderRadius: 2, backgroundColor: '#9A9EA8', alignSelf: 'center', marginBottom: 14 },
  selfExtra: { paddingHorizontal: 16, paddingBottom: 10, gap: 8 },
  selfExtraArea: { flexGrow: 0, flexShrink: 1, minHeight: 0 },
  selfTools: { paddingHorizontal: 6, paddingBottom: 6 },
  selfTool: { width: 74, alignItems: 'center', gap: 8 },
  selfToolCircle: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  selfToolRing: { borderWidth: 3, borderColor: 'rgba(13,27,76,0.18)' },
  selfToolLabel: { fontSize: 14.5, color: SELF_INK },
  selfHintRow: { alignItems: 'center', paddingHorizontal: 16, paddingTop: 2, gap: 4, flexShrink: 0 },
  selfHint: { fontSize: 13, color: SELF_SECONDARY, textAlign: 'center' },
  selfCenter: { fontSize: 13, fontWeight: '600' },
  selfActions: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingTop: 14, paddingHorizontal: 16, flexShrink: 0 },
  selfPageBtn: {
    width: 50,
    height: 50,
    borderRadius: 25,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: SELF_INK,
    shadowOpacity: 0.14,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 3,
  },
  selfFinish: {
    width: 112,
    height: 50,
    borderRadius: 4,
    backgroundColor: SELF_INK,
    alignItems: 'center',
    justifyContent: 'center',
  },
  selfFinishText: { color: '#FFFFFF', fontSize: 18, fontWeight: '500' },
});

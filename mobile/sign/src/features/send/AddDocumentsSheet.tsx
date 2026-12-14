// Add documents sheet (M-A4 §5; handoff §2A "Add documents sheet"; prototype `shAdd`).
// A grid of outlined circles: **Scan** (native scanner), **Photos** (photo library -> one
// PDF, A12), **Templates** (only while the backend reports sign.templates as available
// and the session may use them, C-17) and **Files** (the system picker: a PDF from this
// phone, OneDrive or Google Drive). PDF only (A11).
//
// Not built (M-A4 §5.4): Email-in and AI tiles. They are not rendered in any build.
// SIGN-FREE-PARITY-1 A3 §5.1 (C-3) — the Send flow's sheet (not "Sign a document", C-5) shows
// one cloud tile per provider the server offers, after the device sources: connected opens
// the picker; otherwise the tile reads "Connect", connects in the OS auth session and then
// opens the picker. The caller owns the picker (it is full screen, so this sheet closes first).
//
// M-A14 §1 item 2: `AddDocumentsSourceSheet` is the "Sign Document" presentation of the
// same sources (a03 / a07): a white bottom sheet with "Add Documents", ⓘ (what each
// source does) and ✕, and outlined circles on a 3-column grid. It only presents; the
// caller runs the source.
//
// M-A14-A1 — it is the app's ONE Add Documents sheet: the Send flow's `AddDocumentsSheet`
// below renders it too (with its cloud tiles as `extraTiles`), and opens its Templates
// list in a separate sheet, as Sign Document does. Each flow keeps its own tile rules.
//
// Every source adds its document through the Send flow controller, exactly as step 1
// did before. Templates are picked inside this sheet (rows, then the sender-variable
// form) and become this flow's draft through the existing from-template route.
import { CLOUD_PICKER_COPY, SHAREPOINT_COPY, type CloudProviderId, type SharePointLibraryView } from '@aramo/sign-client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { ActivityIndicator, Modal, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Path } from 'react-native-svg';

import { useServices } from '../../app/ServicesContext';
import { Button } from '../../components/Button';
import { Sheet } from '../../components/Sheet';
import { useTheme } from '../../theme';
import { cloudKeys, connectForImport, type OpenAuthSession } from '../cloud/cloudStorage';
import { defaultOpenAuth, useCloudSourceTiles } from '../cloud/CloudStorageViews';
import { loadSharePointSources, sharePointKeys } from '../cloud/sharePoint';
import { useSenderContext } from '../inbox/queries';
import { EmptyState } from '../inbox/ui';
import { TemplateRows } from '../templates/TemplateRows';
import { landingStep } from '../templates/roleBindingModel';
import { TemplateUseForm } from '../templates/TemplateUseForm';
import { useTemplatesView } from '../templates/useTemplates';
import { wordUploadEnabled } from './fileValidation';
import { usePhotoEditor } from './photoEdit/PhotoEditor';
import { pickPhotosToPdf } from './photos';
import type { SendFlowController } from './sendFlowController';
import { pickPdf, scanToPdf, type SourceResult } from './sources';
import { createFromTemplate, type SenderTemplate } from './templates';
import type { SendStep } from '../../state/draftStore';

export const FILES_NOTE = 'A PDF from this phone, OneDrive or Google Drive';
/** M-A13 R-4 — while the server converts Word files. */
export const FILES_NOTE_WORD = 'A PDF or Word file from this phone, OneDrive or Google Drive';
export const SOURCE_UNAVAILABLE = 'That source isn’t available on this phone.';

export type AddSourceKey = 'scan' | 'photos' | 'templates' | 'files';

export interface AddSourceTile {
  readonly key: AddSourceKey;
  readonly label: string;
  readonly hint: string;
  readonly icon: string;
}

const TILES: Record<AddSourceKey, AddSourceTile> = {
  scan: {
    key: 'scan',
    label: 'Scan',
    hint: 'Use the camera. Edges are found for you.',
    icon: 'M4 7V5a1 1 0 0 1 1-1h2M17 4h2a1 1 0 0 1 1 1v2M20 17v2a1 1 0 0 1-1 1h-2M7 20H5a1 1 0 0 1-1-1v-2M7 12h10',
  },
  photos: {
    key: 'photos',
    label: 'Photos',
    hint: 'Choose photos. They become one PDF.',
    icon: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15.5 9a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3',
  },
  templates: {
    key: 'templates',
    label: 'Templates',
    hint: 'Start from one of your templates.',
    icon: 'M4 4h16v16H4zM4 9h16M9 9v11',
  },
  files: { key: 'files', label: 'Files', hint: FILES_NOTE, icon: 'M3 6h6l2 2h10v11H3z' },
};

/** The tiles, in the prototype's order. Templates only when the backend allows it. */
export function addSourceTiles(templatesEnabled: boolean): readonly AddSourceTile[] {
  return [TILES.scan, TILES.photos, ...(templatesEnabled ? [TILES.templates] : []), TILES.files];
}

/**
 * Run one source and add what it returns to the draft. Returns the refusal to show, or
 * null when the source was cancelled or the document was added.
 */
export async function addFromSource(
  controller: Pick<SendFlowController, 'addDocument' | 'addWordDocument' | 'snapshot'>,
  get: () => Promise<SourceResult>,
): Promise<{ readonly added: boolean; readonly refusal: string | null }> {
  let r: SourceResult;
  try {
    r = await get();
  } catch {
    return { added: false, refusal: SOURCE_UNAVAILABLE };
  }
  if (r.kind === 'cancelled') return { added: false, refusal: null };
  if (r.kind === 'refused') return { added: false, refusal: r.message };
  if (r.word) {
    // M-A13 R-4 — uploaded now; the server converts it to PDF.
    await controller.addWordDocument({ title: r.title, filename: r.filename, bytes: r.bytes });
    return { added: !controller.snapshot.error, refusal: null };
  }
  await controller.addDocument({
    title: r.title,
    filename: r.filename,
    bytes: r.bytes,
    ...(r.pages ? { pages: r.pages } : {}),
  });
  return { added: !controller.snapshot.error, refusal: null };
}

// ── M-A14 "Sign Document" presentation (a03, a07) ───────────────────────────

/** A flow-specific tile after the device sources (the Send flow's cloud tiles, A3 §5.1). */
export interface AddSourceExtraTile {
  readonly key: string;
  readonly label: string;
  readonly hint: string;
  readonly icon: string;
  readonly testID: string;
  readonly accessibilityLabel?: string;
  /** A short line under the label (a cloud tile not connected: "Connect"). */
  readonly tag?: string;
  readonly onPress: () => void;
}

const INK = '#0D1B4C';
// A source the plan doesn't include (shown, greyed, with "Upgrade").
const OFF = '#9AA0AE';
const SECONDARY = '#4A5578';

/** The prototype's source glyphs (24-unit paths, 1.8 stroke). */
const SELF_SOURCE_ICONS: Record<AddSourceKey, string> = {
  scan: 'M4 7V5a1 1 0 0 1 1-1h2M17 4h2a1 1 0 0 1 1 1v2M20 17v2a1 1 0 0 1-1 1h-2M7 20H5a1 1 0 0 1-1-1v-2M8 9h8v6H8zM6 12h12',
  photos: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15.5 9a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3',
  templates: 'M4 4h16v16H4zM4 9h16M10 9v11',
  files: 'M3 7a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z',
};

const ICON_PATHS = {
  info: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 16v-5M12 8h.01',
  close: 'M18 6 6 18M6 6l12 12',
} as const;

function Glyph({ d, size, color, width = 1.8 }: { d: string; size: number; color: string; width?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round">
      <Path d={d} />
    </Svg>
  );
}

export function AddDocumentsSourceSheet({
  visible,
  tiles,
  onPick,
  onClose,
  busy = false,
  error = null,
  filesNote,
  upgradeKeys = [],
  extraTiles = [],
  children,
}: {
  readonly visible: boolean;
  readonly tiles: readonly AddSourceTile[];
  readonly onPick: (key: AddSourceKey) => void;
  readonly onClose: () => void;
  /** A source is running. */
  readonly busy?: boolean;
  readonly error?: string | null;
  /** What Files accepts (PDF, or PDF and Word while the server converts). */
  readonly filesNote?: string;
  /** Tiles the plan doesn't include: shown with an "Upgrade" tag (they open Plans). */
  readonly upgradeKeys?: readonly AddSourceKey[];
  /** M-A14-A1 — tiles after the device sources, drawn the same way (the Send flow's cloud). */
  readonly extraTiles?: readonly AddSourceExtraTile[];
  /** Rendered inside the sheet's modal (e.g. the photo edit step). */
  readonly children?: ReactNode;
}) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const ios = Platform.OS === 'ios';
  const [info, setInfo] = useState(false);
  const close = () => {
    setInfo(false);
    onClose();
  };
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={close} statusBarTranslucent navigationBarTranslucent>
      <View style={styles.sheetRoot}>
        <Pressable
          testID="add-docs-scrim"
          onPress={close}
          accessible={false}
          importantForAccessibility="no"
          style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(40,40,48,0.32)' }]}
        />
        <View
          accessibilityViewIsModal
          onAccessibilityEscape={close}
          testID="add-docs-sheet"
          style={[
            styles.sheet,
            {
              borderTopLeftRadius: ios ? 40 : 28,
              borderTopRightRadius: ios ? 40 : 28,
              paddingBottom: Math.max(insets.bottom, ios ? 0 : 12) + (ios ? 24 : 24),
            },
          ]}
        >
          <View style={styles.sheetHead}>
            <View style={styles.sheetSide} />
            <View style={styles.sheetTitleRow}>
              <Text accessibilityRole="header" style={[styles.sheetTitle, { fontFamily: t.font.family }]}>
                Add Documents
              </Text>
              <Pressable
                testID="add-docs-info"
                onPress={() => setInfo((i) => !i)}
                accessibilityRole="button"
                accessibilityLabel="About these sources"
                hitSlop={12}
              >
                <Glyph d={ICON_PATHS.info} size={20} color={SECONDARY} width={2} />
              </Pressable>
            </View>
            <View style={[styles.sheetSide, { alignItems: 'flex-end' }]}>
              <Pressable
                testID="add-docs-close"
                onPress={close}
                accessibilityRole="button"
                accessibilityLabel="Close"
                style={styles.sheetClose}
              >
                <Glyph d={ICON_PATHS.close} size={20} color={INK} width={2.2} />
              </Pressable>
            </View>
          </View>
          {info ? (
            <View testID="add-docs-info-body" style={styles.info}>
              {tiles.map((tile) => (
                <Text key={tile.key} style={[styles.infoLine, { fontFamily: t.font.family }]}>
                  <Text style={{ fontWeight: '600' }}>{tile.label}</Text>
                  {` · ${tile.key === 'files' && filesNote ? filesNote : tile.hint}`}
                </Text>
              ))}
              {extraTiles.map((tile) => (
                <Text key={tile.key} style={[styles.infoLine, { fontFamily: t.font.family }]}>
                  <Text style={{ fontWeight: '600' }}>{tile.label}</Text>
                  {` · ${tile.hint}`}
                </Text>
              ))}
              <Button title="Got it" variant="text" onPress={() => setInfo(false)} />
            </View>
          ) : (
            <View style={styles.selfGrid}>
              {tiles.map((tile) => (
                <Pressable
                  key={tile.key}
                  testID={`self-source-${tile.key}`}
                  onPress={() => onPick(tile.key)}
                  disabled={busy}
                  accessibilityRole="button"
                  accessibilityLabel={upgradeKeys.includes(tile.key) ? `${tile.label}, available with upgrade` : tile.label}
                  accessibilityHint={
                    upgradeKeys.includes(tile.key)
                      ? 'Available on paid plans. Opens Plans.'
                      : tile.key === 'files' && filesNote
                        ? filesNote
                        : tile.hint
                  }
                  accessibilityState={{ disabled: busy }}
                  style={[styles.selfTile, { opacity: busy ? 0.42 : 1 }]}
                >
                  {/* Not on this plan: a greyed circle with "Upgrade" above it (still opens Plans). */}
                  <View testID={`self-circle-${tile.key}`} style={[styles.selfCircle, upgradeKeys.includes(tile.key) && styles.selfCircleOff]}>
                    <Glyph d={SELF_SOURCE_ICONS[tile.key]} size={28} color={upgradeKeys.includes(tile.key) ? OFF : INK} />
                    {upgradeKeys.includes(tile.key) ? (
                      <View testID={`upgrade-tag-${tile.key}`} style={styles.upgradeTag}>
                        <Text style={[styles.upgradeText, { fontFamily: t.font.family }]}>Upgrade</Text>
                      </View>
                    ) : null}
                  </View>
                  <Text style={[styles.selfLabel, upgradeKeys.includes(tile.key) && { color: OFF }, { fontFamily: t.font.family }]}>{tile.label}</Text>
                </Pressable>
              ))}
              {extraTiles.map((tile) => (
                <Pressable
                  key={tile.key}
                  testID={tile.testID}
                  onPress={tile.onPress}
                  disabled={busy}
                  accessibilityRole="button"
                  accessibilityLabel={tile.accessibilityLabel ?? tile.label}
                  accessibilityHint={tile.hint}
                  accessibilityState={{ disabled: busy }}
                  style={[styles.selfTile, { opacity: busy ? 0.42 : 1 }]}
                >
                  <View style={styles.selfCircle}>
                    <Glyph d={tile.icon} size={28} color={INK} />
                  </View>
                  <Text style={[styles.selfLabel, { fontFamily: t.font.family }]}>{tile.label}</Text>
                  {tile.tag ? (
                    <Text style={[styles.selfTag, { color: t.color.accent, fontFamily: t.font.family }]}>{tile.tag}</Text>
                  ) : null}
                </Pressable>
              ))}
            </View>
          )}
          {busy ? <ActivityIndicator color={t.color.accent} accessibilityLabel="Adding the document" style={{ marginTop: 16 }} /> : null}
          {error ? (
            <Text accessibilityRole="alert" style={[styles.selfError, { color: t.color.destructive, fontFamily: t.font.family }]}>
              {error}
            </Text>
          ) : null}
        </View>
        {children}
      </View>
    </Modal>
  );
}

const RUN: Record<Exclude<AddSourceKey, 'templates'>, () => Promise<SourceResult>> = {
  scan: scanToPdf,
  photos: () => pickPhotosToPdf(),
  files: pickPdf,
};

/** iOS: wait for one sheet to go before presenting the next (as Sign Document does). */
const MODAL_HANDOFF_MS = 350;

/** A3 §5.1 — a cloud tile's glyph. */
const CLOUD_ICON = 'M7 18a4.5 4.5 0 0 1-.7-8.95A6 6 0 0 1 17.8 8.6 4.7 4.7 0 0 1 17.5 18z';

type Mode = { readonly kind: 'sources' } | { readonly kind: 'templates' } | { readonly kind: 'template'; readonly template: SenderTemplate };

export function AddDocumentsSheet({
  visible,
  onClose,
  controller,
  busy,
  error,
  templatesEnabled,
  onAdded,
  onCloud,
  onSharePoint,
  openAuth = defaultOpenAuth,
}: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly controller: SendFlowController;
  /** The flow is already adding a document. */
  readonly busy: boolean;
  /** The flow's own error (e.g. the document couldn't be stored). */
  readonly error: string | null;
  /** sign.templates available + permitted (backend), and the draft can still start from one. */
  readonly templatesEnabled: boolean;
  /** A document (or a template draft) was added; `step` is where a template draft opens. */
  readonly onAdded: (step?: SendStep) => void;
  /** A3 §5.1 — open the cloud picker for a connected provider (no cloud tiles without it). */
  readonly onCloud?: (provider: CloudProviderId) => void;
  /** Org Microsoft SharePoint Phase 3 R-7 — open the SharePoint picker over these granted libraries. */
  readonly onSharePoint?: (libraries: readonly SharePointLibraryView[]) => void;
  readonly openAuth?: OpenAuthSession;
}) {
  const t = useTheme();
  const { workspace } = useServices();
  const qc = useQueryClient();
  const cloudTiles = useCloudSourceTiles(visible && onCloud !== undefined);
  // Org Microsoft SharePoint Phase 3 R-7 — Business only; the server lists the granted libraries
  // (none while SharePoint is not available to this user).
  const business = useSenderContext().data?.tenant?.kind === 'BUSINESS';
  const sharePoint = useQuery({ queryKey: sharePointKeys.sources, queryFn: () => loadSharePointSources(workspace), enabled: visible && business && onSharePoint !== undefined });
  const sharePointLibraries = sharePoint.data ?? [];
  const [mode, setMode] = useState<Mode>({ kind: 'sources' });
  const [running, setRunning] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const templates = useTemplatesView(visible && templatesEnabled && mode.kind !== 'sources');
  // M-A13 #9 — chosen photos get a crop / straighten / rotate step before the PDF.
  const photoEditor = usePhotoEditor();
  // M-A13 R-4 — Word files only while the server advertises conversion.
  const wordAllowed = wordUploadEnabled(useSenderContext().data);

  const close = () => {
    setMode({ kind: 'sources' });
    setRefusal(null);
    onClose();
  };

  const run = async (key: Exclude<AddSourceKey, 'templates'>) => {
    setRefusal(null);
    setRunning(true);
    try {
      const out = await addFromSource(
        controller,
        key === 'photos'
          ? () => pickPhotosToPdf(new Date(), photoEditor.edit)
          : key === 'files'
            ? () => pickPdf({ wordAllowed })
            : RUN[key],
      );
      if (out.refusal) setRefusal(out.refusal);
      if (out.added) {
        close();
        onAdded();
      }
    } finally {
      setRunning(false);
    }
  };

  const openCloud = async (provider: CloudProviderId, connected: boolean) => {
    if (!onCloud) return;
    if (connected) {
      close();
      onCloud(provider);
      return;
    }
    setRefusal(null);
    setRunning(true);
    try {
      const out = await connectForImport(workspace, provider, openAuth);
      void qc.invalidateQueries({ queryKey: cloudKeys.all });
      if (out.connected) {
        close();
        onCloud(provider);
      } else if (out.message) setRefusal(out.message);
    } finally {
      setRunning(false);
    }
  };

  const disabled = busy || running;
  const view = templates.view;

  // M-A14-A1 §1.5 — Templates opens its own sheet; iOS presents one modal at a time, so the
  // next sheet opens once the current one has gone.
  const [between, setBetween] = useState(false);
  const handOff = (next: Mode) => {
    setRefusal(null);
    setBetween(true);
    setTimeout(
      () => {
        setMode(next);
        setBetween(false);
      },
      Platform.OS === 'ios' ? MODAL_HANDOFF_MS : 0,
    );
  };

  const cloudExtra: readonly AddSourceExtraTile[] = cloudTiles.map((c) => ({
    key: c.provider,
    label: c.label,
    hint: CLOUD_PICKER_COPY.title(c.provider),
    icon: CLOUD_ICON,
    testID: `add-source-cloud-${c.provider}`,
    accessibilityLabel: c.connected ? c.label : `${CLOUD_PICKER_COPY.connect} ${c.label}`,
    ...(c.connected ? {} : { tag: CLOUD_PICKER_COPY.connect }),
    onPress: () => void openCloud(c.provider, c.connected),
  }));
  const sharePointExtra: readonly AddSourceExtraTile[] =
    onSharePoint !== undefined && sharePointLibraries.length > 0
      ? [
          {
            key: 'sharepoint',
            label: SHAREPOINT_COPY.source_button,
            hint: SHAREPOINT_COPY.picker_title,
            icon: CLOUD_ICON,
            testID: 'add-source-sharepoint',
            accessibilityLabel: SHAREPOINT_COPY.open_source,
            onPress: () => {
              close();
              onSharePoint(sharePointLibraries);
            },
          },
        ]
      : [];

  return (
    <>
      {/* PO ruling 2026-11-25 — the FIELD-PARITY-2 A-3 upload choices ("Import fields from a
          fillable PDF", "Apply text tags") are not offered in the app: too technical for a
          phone sender, and no comparable Sign app has them on the add-document screen.
          Documents added here upload with neither (the controller's default). */}
      <AddDocumentsSourceSheet
        visible={visible && !between && mode.kind === 'sources'}
        tiles={addSourceTiles(templatesEnabled)}
        onPick={(key) => (key === 'templates' ? handOff({ kind: 'templates' }) : void run(key))}
        onClose={close}
        busy={disabled}
        error={refusal ?? error}
        filesNote={wordAllowed ? FILES_NOTE_WORD : FILES_NOTE}
        extraTiles={[...cloudExtra, ...sharePointExtra]}
      >
        {photoEditor.element}
      </AddDocumentsSourceSheet>
      <Sheet
        visible={visible && !between && mode.kind !== 'sources'}
        onClose={close}
        title={mode.kind === 'template' ? mode.template.name : 'Templates'}
      >
        {mode.kind === 'templates' ? (
          <>
            {view.kind === 'loading' ? (
              <ActivityIndicator color={t.color.accent} accessibilityLabel="Loading templates" />
            ) : view.kind === 'list' ? (
              <TemplateRows rows={view.rows} onUse={(template) => setMode({ kind: 'template', template })} />
            ) : view.kind === 'empty' ? (
              <EmptyState title="No templates" body={view.message} />
            ) : view.kind === 'upsell' ? (
              // UAT DOC-11 — the Free plan: the upgrade prompt, not "aren't available".
              <EmptyState title="Not included in the Free plan" body={`${view.message} See Account → Plans.`} />
            ) : (
              <EmptyState title="Templates aren’t available" body={view.message} />
            )}
            {(view.kind === 'list' || view.kind === 'empty') && view.note ? (
              <Text style={[styles.caption, { color: t.color.textSecondary, fontFamily: t.font.family }]}>{view.note}</Text>
            ) : null}
            <Button testID="add-docs-templates-back" title="Back" variant="text" onPress={() => handOff({ kind: 'sources' })} />
          </>
        ) : mode.kind === 'template' ? (
          <TemplateUseForm
            key={mode.template.id}
            template={mode.template}
            cancelTitle="Back"
            onCancel={() => setMode({ kind: 'templates' })}
            onRolesChanged={templates.refetch}
            onCreate={async (values, idempotencyKey, binding) => {
              const v = await createFromTemplate(workspace, {
                templateId: mode.template.id,
                values,
                idempotencyKey,
                ...(binding ? { binding } : {}),
              });
              // Role-bound: Review when the server bound everything, else Recipients.
              const step = binding ? landingStep(v.env) : 'recipients';
              await controller.adoptTemplateEnvelope(v, step);
              close();
              onAdded(step);
            }}
          />
        ) : null}
      </Sheet>
    </>
  );
}

const styles = StyleSheet.create({
  caption: { fontSize: 12.5, lineHeight: 18, textAlign: 'center' },
  sheetRoot: { flex: 1, justifyContent: 'flex-end' },
  sheet: { backgroundColor: '#FFFFFF', paddingTop: 28 },
  sheetHead: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 20, marginBottom: 26 },
  sheetSide: { width: 52 },
  sheetTitleRow: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  sheetTitle: { fontSize: 23, fontWeight: '700', color: INK },
  sheetClose: { width: 40, height: 40, borderRadius: 20, backgroundColor: '#ECECF1', alignItems: 'center', justifyContent: 'center' },
  selfGrid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-start', alignSelf: 'center', width: 300, rowGap: 20 },
  selfTile: { width: 100, alignItems: 'center', gap: 8 },
  selfCircle: { width: 74, height: 74, borderRadius: 37, borderWidth: 1.5, borderColor: INK, alignItems: 'center', justifyContent: 'center' },
  selfLabel: { fontSize: 15, fontWeight: '500', color: INK, textAlign: 'center' },
  selfCircleOff: { borderColor: OFF, backgroundColor: '#F2F3F7' },
  upgradeTag: { position: 'absolute', top: -11, alignSelf: 'center', backgroundColor: INK, borderRadius: 10, paddingHorizontal: 8, paddingVertical: 2 },
  upgradeText: { color: '#FFFFFF', fontSize: 11, fontWeight: '600' },
  selfTag: { fontSize: 12.5, fontWeight: '600', textAlign: 'center', marginTop: -4 },
  selfError: { fontSize: 14, textAlign: 'center', paddingHorizontal: 24, marginTop: 14 },
  info: { paddingHorizontal: 24, gap: 10 },
  infoLine: { fontSize: 15, lineHeight: 21, color: INK },
});

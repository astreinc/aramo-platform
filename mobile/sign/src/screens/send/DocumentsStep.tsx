// Step 1 "What do you want to send?" (handoff §4.6 + §2A; directive §5 as amended by
// M-A4 §5).
//   - The Personal limit banner first, when it applies (from the billing account).
//   - The documents added so far, each removable.
//   - **Add documents** opens the Add documents sheet (Scan · Photos · Templates · Files).
//     A new, empty envelope opens the sheet straight away (the + flows open it).
//   - Templates appear in the sheet only while the backend reports sign.templates as
//     available (C-17), and only before anything is added.
// Adding any document moves to step 2.
// M-A12 W1-B: each document shows its page count and a "…" menu (Rename, Move up /
// down, Remove); Rename and reordering apply to documents not uploaded yet.
// SIGN-FREE-PARITY-1 A3 §5: a cloud tile opens the full-screen cloud picker; Add closes it
// and imports the chosen files one call each, in order. Each shows "Adding from …" on the
// list, then joins the documents with "From Google Drive · 1.2 MB"; a refused file keeps its
// row with the server's words and Remove, and the others still import. When every file was
// added the flow moves on, as for any other source.
import { CLOUD_PICKER_COPY, CLOUD_STORAGE_COPY, GOOGLE_PICKER_COPY, splitPickedFiles, type CloudPick, type CloudProviderId, type SharePointLibraryView } from '@aramo/sign-client';
import { useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TextInput, View } from 'react-native';

import { Banner } from '../../components/Banner';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { Sheet } from '../../components/Sheet';
import type { LimitBanner } from '../../features/inbox/allowance';
import { CloudPicker } from '../../features/cloud/CloudPicker';
import { cloudImportAddingLabel, importCloudPicks, type CloudImportRow, type CloudImportSourceKey } from '../../features/cloud/cloudPickerModel';
import { SharePointPicker } from '../../features/cloud/SharePointPicker';
import { pickFromGoogleDrive, type OpenAuthSession } from '../../features/cloud/cloudStorage';
import { isApiError } from '../../api/errors';
import { refusalMessage } from '../../api/refusalMessages';
import { useServices } from '../../app/ServicesContext';
import { defaultOpenAuth } from '../../features/cloud/CloudStorageViews';
import { useSenderContext } from '../../features/inbox/queries';
import { AddDocumentsSheet } from '../../features/send/AddDocumentsSheet';
import { wordUploadEnabled } from '../../features/send/fileValidation';
import type { CloudImportOutcome, SendFlowController, SendFlowState } from '../../features/send/sendFlowController';
import { ErrorText, StepTitle } from '../../features/send/ui';
import type { SendStep } from '../../state/draftStore';
import { useTheme } from '../../theme';
import { DocumentPreview } from './DocumentPreview';

export function DocumentsStep({
  controller,
  state,
  limit,
  templatesEnabled,
  onPicked,
  openAuth = defaultOpenAuth,
}: {
  readonly controller: SendFlowController;
  readonly state: SendFlowState;
  readonly limit: LimitBanner | null;
  /** The backend's sign.templates availability + permission (never derived here). */
  readonly templatesEnabled: boolean;
  readonly onPicked: (step?: SendStep) => void;
  /** The OS auth session for connecting cloud storage (tests pass a fake). */
  readonly openAuth?: OpenAuthSession;
}) {
  const t = useTheme();
  const docs = state.draft?.payload.documents ?? [];
  // A3 §5 — the cloud picker (one provider at a time), the files being added, and the
  // "From Google Drive · 1.2 MB" line of each document added from cloud storage.
  const [picker, setPicker] = useState<CloudProviderId | null>(null);
  // Org Microsoft SharePoint Phase 3 R-7 — the organization's granted libraries, when picking from SharePoint.
  const [sharePointLibraries, setSharePointLibraries] = useState<readonly SharePointLibraryView[] | null>(null);
  const [cloudRows, setCloudRows] = useState<readonly CloudImportRow[]>([]);
  const [cloudMeta, setCloudMeta] = useState<Readonly<Record<string, string>>>({});
  const importing = useRef(false);
  const { workspace } = useServices();
  const [cloudError, setCloudError] = useState<string | null>(null);
  const includeWord = wordUploadEnabled(useSenderContext().data);

  /** A3 §5.4 — the chosen files, imported one call each in order (a refusal marks that row only). */
  const runImports = async (source: CloudImportSourceKey, picks: readonly CloudPick[], importOne: (p: CloudPick) => Promise<CloudImportOutcome>) => {
    if (picks.length === 0 || importing.current) return;
    importing.current = true;
    try {
      const report = await importCloudPicks(source, picks, importOne, (row) =>
        setCloudRows((rows) =>
          row.status === 'done'
            ? rows.filter((r) => r.id !== row.id)
            : rows.some((r) => r.id === row.id)
              ? rows.map((r) => (r.id === row.id ? row : r))
              : [...rows, row],
        ),
      );
      if (report.added.length > 0) {
        setCloudMeta((m) => ({ ...m, ...Object.fromEntries(report.added.map((a) => [a.docKey, a.meta])) }));
      }
      if (report.failed === 0 && report.added.length > 0) onPicked();
    } finally {
      importing.current = false;
    }
  };

  const addFromCloud = async (provider: CloudProviderId, picks: readonly CloudPick[]) => {
    setPicker(null);
    await runImports(provider, picks, (p) => controller.addCloudDocument({ provider, fileId: p.id, filename: p.name }));
  };

  /** Org Microsoft SharePoint Phase 3 R-7 — files of one granted SharePoint library, the same import path. */
  const addFromSharePoint = async (lib: SharePointLibraryView, picks: readonly CloudPick[]) => {
    setSharePointLibraries(null);
    await runImports('sharepoint', picks, (p) => controller.addCloudDocument({ sharepoint: { site_id: lib.site_id, drive_id: lib.drive_id }, fileId: p.id, filename: p.name }));
  };

  /** A4 G-4 — Google Drive: Google's own picker in the in-app browser, then the same import. */
  const addFromGoogle = async () => {
    setPicker(null);
    setCloudError(null);
    try {
      const r = await pickFromGoogleDrive(workspace, openAuth);
      if (r.status === 'cancelled') return;
      if (r.status === 'failed') {
        setCloudError(r.reason === 'cloud_picker_link_expired' ? GOOGLE_PICKER_COPY.link_expired : GOOGLE_PICKER_COPY.unavailable);
        return;
      }
      const { picks, refused } = splitPickedFiles(r.files);
      if (refused.length > 0) {
        setCloudRows((rows) => [
          ...rows,
          ...refused.map((x, n) => ({ id: `refused-${Date.now()}-${n}`, provider: 'google_drive' as const, name: x.name, size: null, status: 'failed' as const, message: x.reason })),
        ]);
      }
      if (picks.length > 0) await addFromCloud('google_drive', picks);
    } catch (e) {
      setCloudError(isApiError(e) ? refusalMessage(e) : CLOUD_STORAGE_COPY.failed);
    }
  };
  const isNew = docs.length === 0 && !state.draft?.envelopeId;
  const [sheet, setSheet] = useState(isNew);
  const canUseTemplate = templatesEnabled && isNew;
  const busy = state.busy === 'adding';
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ key: string; title: string } | null>(null);
  const [preview, setPreview] = useState<{ key: string; title: string } | null>(null);
  const mi = docs.findIndex((d) => d.key === menuFor);
  const md = docs[mi];
  const local = (i: number) => (docs[i]?.pendingUpload ?? null) !== null;

  return (
    <View style={styles.body}>
      {limit ? <Banner title={limit.title} body={limit.body} /> : null}
      <StepTitle>What do you want to send?</StepTitle>

      {docs.length > 0 || cloudRows.length > 0 ? (
        <>
          <Text accessibilityRole="header" style={[styles.section, { color: t.color.textSecondary }]}>
            Documents
          </Text>
          <Card>
            {docs.map((d, i) => (
              <View
                key={d.key}
                style={[
                  styles.docRow,
                  i < docs.length - 1 ? { borderBottomWidth: t.size.separatorWidth, borderBottomColor: t.color.separator } : null,
                ]}
              >
                <View style={styles.docText}>
                  <Text numberOfLines={2} style={{ color: t.color.text, fontSize: 16, fontWeight: '600', fontFamily: t.font.family }}>
                    {d.title}
                  </Text>
                  <Text style={{ color: t.color.textSecondary, fontSize: 13, fontFamily: t.font.family }}>
                    {[
                      cloudMeta[d.key] ?? null,
                      d.pages ? `${d.pages.length} ${d.pages.length === 1 ? 'page' : 'pages'}` : null,
                      d.pendingUpload ? 'Not uploaded yet' : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </Text>
                </View>
                <Button
                  testID={`doc-menu-${i}`}
                  title="…"
                  variant="text"
                  accessibilityLabel={`More for ${d.title}`}
                  onPress={() => setMenuFor(d.key)}
                />
              </View>
            ))}
            {cloudRows.map((r, i) => (
              <View
                key={`cloud-${r.id}`}
                testID={`cloud-row-${r.id}`}
                accessible
                accessibilityLabel={`${r.name}, ${r.status === 'adding' ? cloudImportAddingLabel(r.provider) : (r.message ?? '')}`}
                style={[
                  styles.docRow,
                  docs.length > 0 || i > 0 ? { borderTopWidth: t.size.separatorWidth, borderTopColor: t.color.separator } : null,
                ]}
              >
                <View style={styles.docText}>
                  <Text numberOfLines={2} style={{ color: t.color.text, fontSize: 16, fontWeight: '600', fontFamily: t.font.family }}>
                    {r.name}
                  </Text>
                  <Text
                    accessibilityRole={r.status === 'failed' ? 'alert' : undefined}
                    style={{ color: r.status === 'failed' ? t.color.destructive : t.color.textSecondary, fontSize: 13, fontFamily: t.font.family }}
                  >
                    {r.status === 'adding' ? cloudImportAddingLabel(r.provider) : r.message}
                  </Text>
                </View>
                {r.status === 'adding' ? (
                  <ActivityIndicator color={t.color.accent} style={{ marginRight: 12 }} />
                ) : (
                  <Button
                    testID={`cloud-row-remove-${r.id}`}
                    title={CLOUD_PICKER_COPY.remove}
                    variant="text"
                    accessibilityLabel={`${CLOUD_PICKER_COPY.remove} ${r.name}`}
                    onPress={() => setCloudRows((rows) => rows.filter((x) => x.id !== r.id))}
                  />
                )}
              </View>
            ))}
          </Card>
        </>
      ) : (
        <Text style={[styles.lead, { color: t.color.textSecondary, fontFamily: t.font.family }]}>
          Scan a document, choose photos or pick a PDF.
        </Text>
      )}

      <Button
        title={docs.length > 0 ? 'Add another document' : 'Add documents'}
        variant={docs.length > 0 ? 'secondary' : 'primary'}
        busy={busy}
        onPress={() => setSheet(true)}
        testID="add-documents"
      />
      {!sheet ? <ErrorText>{state.error}</ErrorText> : null}
      {!sheet && cloudError !== null ? <ErrorText>{cloudError}</ErrorText> : null}

      <Sheet visible={md !== undefined && renaming === null} onClose={() => setMenuFor(null)} title={md?.title ?? 'Document'}>
        {/* PO 2026-11-18 — check the document before going on (every page, nothing changed). */}
        {md ? (
          <Button
            testID="doc-preview"
            title="Preview"
            variant="secondary"
            onPress={() => {
              setPreview({ key: md.key, title: md.title });
              setMenuFor(null);
            }}
          />
        ) : null}
        {md && local(mi) ? (
          <Button testID="doc-rename" title="Rename" variant="secondary" onPress={() => setRenaming({ key: md.key, title: md.title })} />
        ) : null}
        {md && local(mi) && local(mi - 1) ? (
          <Button
            testID="doc-up"
            title="Move up"
            variant="secondary"
            onPress={() => {
              controller.moveDocument(md.key, -1);
              setMenuFor(null);
            }}
          />
        ) : null}
        {md && local(mi) && local(mi + 1) ? (
          <Button
            testID="doc-down"
            title="Move down"
            variant="secondary"
            onPress={() => {
              controller.moveDocument(md.key, 1);
              setMenuFor(null);
            }}
          />
        ) : null}
        {md ? (
          <Button
            testID="doc-remove"
            title="Remove"
            variant="destructive"
            accessibilityLabel={`Remove ${md.title}`}
            onPress={() => {
              setMenuFor(null);
              void controller.removeDocument(md.key);
            }}
          />
        ) : null}
        <Button title="Cancel" variant="text" onPress={() => setMenuFor(null)} />
      </Sheet>
      <DocumentPreview doc={preview} load={(key) => controller.documentAsset(key)} onClose={() => setPreview(null)} />
      <Sheet visible={renaming !== null} onClose={() => setRenaming(null)} title="Rename">
        <TextInput
          testID="doc-rename-input"
          value={renaming?.title ?? ''}
          onChangeText={(v) => setRenaming((r) => (r ? { ...r, title: v } : r))}
          accessibilityLabel="Document name"
          autoFocus
          maxLength={200}
          style={[styles.input, { borderColor: t.color.separator, color: t.color.text, backgroundColor: t.color.surface }]}
        />
        <Button
          testID="doc-rename-save"
          title="Save"
          disabled={!renaming?.title.trim()}
          onPress={() => {
            if (renaming) controller.renameDocument(renaming.key, renaming.title);
            setRenaming(null);
            setMenuFor(null);
          }}
        />
      </Sheet>

      <AddDocumentsSheet
        visible={sheet}
        onClose={() => setSheet(false)}
        controller={controller}
        busy={busy}
        error={state.error}
        templatesEnabled={canUseTemplate}
        onAdded={onPicked}
        onCloud={(p) => (p === 'google_drive' ? void addFromGoogle() : setPicker(p))}
        onSharePoint={(libs) => setSharePointLibraries(libs)}
        openAuth={openAuth}
      />
      {picker !== null ? (
        <CloudPicker
          provider={picker}
          includeWord={includeWord}
          openAuth={openAuth}
          onClose={() => setPicker(null)}
          onAdd={(picks) => void addFromCloud(picker, picks)}
        />
      ) : null}
      {sharePointLibraries !== null ? (
        <SharePointPicker
          libraries={sharePointLibraries}
          includeWord={includeWord}
          onClose={() => setSharePointLibraries(null)}
          onAdd={(lib, picks) => void addFromSharePoint(lib, picks)}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  body: { gap: 14, padding: 16 },
  lead: { fontSize: 15, lineHeight: 21 },
  section: { fontSize: 13, fontWeight: '600', textTransform: 'uppercase', marginTop: 8, marginLeft: 4 },
  docRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingLeft: 16, paddingRight: 4, paddingVertical: 8 },
  docText: { flex: 1, minWidth: 0, gap: 2 },
  input: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, minHeight: 44, fontSize: 16 },
});

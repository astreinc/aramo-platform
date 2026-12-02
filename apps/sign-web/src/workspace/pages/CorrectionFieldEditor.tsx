import { useCallback, useEffect, useMemo, useState } from 'react';
import { loadPdf, type LoadedPdf } from '@aramo/document-templates-web/pdf';
import { PlacementEditor, type PlacedField, type PlacementAssignee, type PlacementDocument } from '@aramo/field-placement-web';

import { errorMessage, fetchSourcePdf, type EnvelopeDetail } from '../api';
import { ErrorBox, Loading } from '../ui';

import { PREPARE_ORDER, prepareCapabilities, toPlaced } from './PrepareEditor';

// SIGN-CORRECT-1 A1 (LOCKED 6bd04541) A1-2 — the existing field editor (the shared
// @aramo/field-placement-web PlacementEditor that Prepare uses) in correction mode:
//   - only the people added in this correction are offered to place fields for;
//   - every field already on the envelope (any recipient) is shown locked, and is put back if
//     the sender deletes it (only the new people's fields leave this editor);
//   - the documents are the envelope's own, shown as they are (nothing is added or changed).
// Nothing is saved here: the new fields go into the correction's add operations.

interface DocPdf {
  docId: string;
  title: string;
  pdf: LoadedPdf;
}

let seq = 0;
const newKey = () => `c${Date.now().toString(36)}${(seq += 1)}`;

export interface CorrectionFieldEditorProps {
  env: EnvelopeDetail;
  /** The signing people added in this correction (their editor keys, names and colours). */
  assignees: readonly PlacementAssignee[];
  /** The new people's fields placed so far (kept when the sender goes back a step). */
  value: readonly PlacedField[];
  onChange: (fields: readonly PlacedField[]) => void;
}

export function CorrectionFieldEditor({ env, assignees, value, onChange }: CorrectionFieldEditorProps) {
  const [docs, setDocs] = useState<DocPdf[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [existing, setExisting] = useState<PlacedField[]>([]);
  const [initial, setInitial] = useState<PlacedField[]>([]);
  const [resetKey, setResetKey] = useState(0);

  useEffect(() => {
    let live = true;
    const loaded: DocPdf[] = [];
    (async () => {
      for (const d of env.documents) {
        const bytes = await fetchSourcePdf(env.id, d.id);
        loaded.push({ docId: d.id, title: d.title, pdf: await loadPdf(bytes) });
      }
      if (!live) return;
      setDocs(loaded);
      const byDoc = new Map(loaded.map((d) => [d.docId, d.pdf.pages]));
      // Every stored field is read-only here (A1-2).
      const kept = env.fields.filter((f) => byDoc.get(f.envelope_document_id)?.[f.page_number] !== undefined).map((f) => ({ ...toPlaced(f), locked: true }));
      setExisting(kept);
      setInitial([...kept, ...value]);
      setResetKey((k) => k + 1);
    })().catch((e: unknown) => {
      if (live) setLoadError(errorMessage(e, 'The document could not be loaded.'));
    });
    return () => {
      live = false;
      for (const d of loaded) d.pdf.destroy();
    };
    // Load once per envelope (the placed value is read only at load).
  }, [env.id]);

  const documents = useMemo<PlacementDocument[]>(() => (docs ?? []).map((d) => ({ id: d.docId, title: d.title, pages: d.pdf.pages })), [docs]);
  const renderPage = useCallback(
    (docId: string, page: number, canvas: HTMLCanvasElement, width: number) => docs?.find((d) => d.docId === docId)?.pdf.render(page, canvas, width) ?? Promise.resolve(),
    [docs],
  );
  // No sender-filled values in a correction (the server refuses them).
  const capabilities = useMemo(() => prepareCapabilities({ sender_filled_fields_enabled: false, mode: env.mode }), [env.mode]);
  const existingIds = useMemo(() => new Set(existing.map((f) => f.id)), [existing]);

  const changed = (fields: readonly PlacedField[]) => {
    const added = fields.filter((f) => !existingIds.has(f.id));
    const ids = new Set(fields.map((f) => f.id));
    if (existing.some((f) => !ids.has(f.id))) {
      // An existing field was deleted: put it back (fields after send are not changed).
      setInitial([...existing, ...added]);
      setResetKey((k) => k + 1);
    }
    onChange(added);
  };

  return (
    <div className="sg-prepare" data-testid="correction-fields">
      <PlacementEditor
        documents={documents}
        renderPage={renderPage}
        surface="send_web"
        paymentsAvailable={false}
        palette={{ order: PREPARE_ORDER }}
        fields={initial}
        resetKey={resetKey}
        onChange={changed}
        assignees={assignees}
        capabilities={capabilities}
        newFieldId={() => newKey()}
        paletteMode="arm"
        precision="integer"
        pageWidth="fit"
        idPrefix="corr"
        copy={{ paletteTitle: 'Fields · click a type, then the page', leftLabel: 'New recipients and fields', rightLabel: 'Field properties' }}
        whoOf={(a) => a.label.split(' ')[0] ?? a.label}
        fitHeight={{ bottomReserve: 120 }}
        status={
          <>
            {loadError !== '' ? <ErrorBox>{loadError}</ErrorBox> : null}
            {docs === null && loadError === '' ? <Loading label="Rendering pages…" /> : null}
          </>
        }
      />
    </div>
  );
}

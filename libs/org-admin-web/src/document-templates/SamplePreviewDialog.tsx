import * as RadixDialog from '@radix-ui/react-dialog';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { safeErrorMessage } from '@aramo/fe-foundation';
import {
  StudioPreview,
  bindingMapFrom,
  orgNameOf,
  type LetterheadInfo,
  type PreviewSource,
  type TemplateSamplePreview,
} from '@aramo/document-templates-web';

import './studio-theme.css';
import './templates.css';

// TEMPLATES-UX-1 (PO 2026-12-17, approved after the Gate-5 report) — "Preview with sample data"
// from the Our templates and gallery side panels, without opening the Studio. It reuses the
// Studio's own paginated preview (StudioPreview) over the EXISTING server sample renders:
//   - an Aramo default:  GET  /v1/document-templates/library/:id/preview (read-only)
//   - a tenant draft:    POST /v1/document-templates/versions/:id/preview (document_template:author;
//                        records the preview, the same step the Studio takes before approval)
// An approved (ACTIVE) tenant version has no server sample render today (the POST is DRAFT-only),
// so the panels offer no sample preview for it (open item for the Lead). Nothing here writes
// content; the server stays authoritative.

export interface SamplePreviewDialogProps {
  /** The template name (dialog title). */
  readonly name: string;
  /** What is shown, e.g. "Draft v4" or "Aramo v3". */
  readonly versionLabel: string;
  readonly templateId: string;
  /** Reads the server's sample render (called once when the dialog opens). */
  readonly load: () => Promise<TemplateSamplePreview>;
  /** The organization line of the page header when the render names none. */
  readonly orgName?: string;
  /** The letterhead logo for the render (null: none). */
  readonly letterheadOf?: (preview: TemplateSamplePreview) => LetterheadInfo | null;
  /** The template's signer roles: one signature block each on the last page. */
  readonly signatureRoles?: ReadonlyArray<{ readonly role_key: string; readonly label: string }>;
  /** Extra footer actions (e.g. open the Studio). */
  readonly actions?: ReactNode;
  readonly onClose: () => void;
}

export const SAMPLE_PREVIEW_NOTE = 'Sample data only. Nothing is sent and no document is created.';

export function SamplePreviewDialog({ name, versionLabel, templateId, load, orgName = '', letterheadOf, signatureRoles, actions, onClose }: SamplePreviewDialogProps) {
  const [preview, setPreview] = useState<TemplateSamplePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [highlight, setHighlight] = useState(true);
  const [zoom, setZoom] = useState(100);

  useEffect(() => {
    let live = true;
    load().then(
      (p) => {
        if (live) setPreview(p);
      },
      (err: unknown) => {
        if (live) setError(safeErrorMessage(err, 'Could not prepare the preview.'));
      },
    );
    return () => {
      live = false;
    };
  }, [load]);

  const map = useMemo(() => bindingMapFrom((preview?.sample_values ?? []).map((s) => ({ key: s.key, label: s.label }))), [preview]);
  const source: PreviewSource | null =
    preview === null
      ? null
      : {
          title: preview.title,
          html: preview.html ?? '',
          mode: 'sample',
          version: versionLabel,
          org: orgNameOf(preview) || orgName,
        };

  return (
    <RadixDialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="ox-modal__overlay" />
        <RadixDialog.Content className="ox-pvdlg" aria-modal="true" data-testid="sample-preview" aria-describedby="ox-pvdlg-note">
          <div className="ox-pvdlg__head">
            <div className="ox-pvdlg__titles">
              <RadixDialog.Title className="ox-modal__title">{name}</RadixDialog.Title>
              <RadixDialog.Description id="ox-pvdlg-note" className="ox-modal__sub">
                {versionLabel} · {SAMPLE_PREVIEW_NOTE}
              </RadixDialog.Description>
            </div>
            {actions}
            <RadixDialog.Close className="ox-btn ox-btn--secondary" data-testid="sample-preview-close">
              Close
            </RadixDialog.Close>
          </div>
          <div className="ox-studio ox-pvdlg__body">
            <div className="pws-root ox-pvdlg__root" data-context="organization">
              <StudioPreview
                source={source}
                loading={preview === null && error === null}
                error={error}
                emptyLabel="This template has nothing to preview yet."
                templateId={templateId}
                map={map}
                highlight={highlight}
                onHighlight={setHighlight}
                zoom={zoom}
                onZoom={setZoom}
                letterhead={preview !== null && letterheadOf !== undefined ? letterheadOf(preview) : null}
                fitToWidth
                signatureRoles={signatureRoles}
              />
            </div>
          </div>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}

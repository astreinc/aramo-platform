import { OrgPageHeader } from '../ui/OrgPage';

import { MicrosoftConnectionPanel } from './MicrosoftConnectionPanel';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-6 — Org Home → Microsoft 365
// (group shared, /org/microsoft): the page header plus the ONE shared panel (Sign Settings →
// Integrations renders the same panel). The panel itself shows read-only for non-managers.
export function MicrosoftPage() {
  return (
    <>
      <OrgPageHeader section="microsoft" />
      <div style={{ maxWidth: 820 }}>
        <MicrosoftConnectionPanel />
      </div>
    </>
  );
}

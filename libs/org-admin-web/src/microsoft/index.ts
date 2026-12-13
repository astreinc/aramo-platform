// @aramo/org-admin-web/microsoft — the organization Microsoft 365 panel ONLY
// (Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-6), a subpath so Sign web can
// render the shared panel without pulling in the Organization route tree.
export { MicrosoftConnectionPanel, microsoftErrorText, type MicrosoftConnectionPanelProps } from './MicrosoftConnectionPanel';
export { microsoftApi, MICROSOFT_API_BASE, type MicrosoftApi } from './microsoft-api';
export {
  MICROSOFT_WORDS,
  MICROSOFT_RETURN_PARAM,
  MICROSOFT_RETURN_REASON_PARAM,
  MICROSOFT_RETURN_OUTCOMES,
  MICROSOFT_PANEL_RETURN_PATHS,
  microsoftReturnOf,
  withoutMicrosoftReturn,
  microsoftReasonText,
  microsoftReturnNotice,
  type MicrosoftReturn,
  type MicrosoftReturnOutcome,
  type MicrosoftPanelState,
} from './microsoft-words';

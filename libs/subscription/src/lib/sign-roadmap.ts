// Aramo-Sign-Coming-Soon-Server-1-Directive-v1_0-LOCKED (d81df592) — the one place that decides
// what Aramo Sign shows as "coming soon" and how a plan's features are named. Screens (web, app)
// only display what the server sends: no client keeps its own list or its own names (R-1, R-4).

import { FEATURE_AVAILABILITY, isFeatureAvailable, type FeatureAvailability } from './feature-availability.js';

export type RoadmapTenantKind = 'PERSONAL' | 'BUSINESS';

export interface SignRoadmapEntry {
  /** Stable key (also the list key on screens). */
  readonly key: string;
  /** The words shown. */
  readonly label: string;
  /** The launch switches that deliver it; empty while nothing is built yet. */
  readonly feature_keys: readonly string[];
  /** Who it is relevant to (K-D1: Business-only entries are not shown to Personal accounts). */
  readonly tenant_kinds: readonly RoadmapTenantKind[];
}

const BOTH: readonly RoadmapTenantKind[] = ['PERSONAL', 'BUSINESS'];
const BUSINESS: readonly RoadmapTenantKind[] = ['BUSINESS'];

/**
 * R-1 — the planned features (Catalog v2 §3, with "Conditional & formula fields" and "Signer groups &
 * signer attachments" split). Conditional fields are built and live (FIELD-PARITY-2) and have no launch
 * switch, so they are not listed. An entry leaves the card when every key is AVAILABLE (R-2); an entry
 * with no key leaves only by editing this list.
 */
export const SIGN_ROADMAP: readonly SignRoadmapEntry[] = [
  { key: 'templates', label: 'Templates', feature_keys: ['sign.templates'], tenant_kinds: BOTH },
  { key: 'forms', label: 'Forms', feature_keys: ['sign.forms'], tenant_kinds: BOTH },
  { key: 'bulk_send', label: 'Bulk send & bulk sign', feature_keys: [], tenant_kinds: BOTH },
  { key: 'signer_groups', label: 'Signer groups', feature_keys: [], tenant_kinds: BOTH },
  { key: 'signer_attachments', label: 'Signer attachments', feature_keys: [], tenant_kinds: BOTH },
  { key: 'formula_fields', label: 'Formula fields', feature_keys: [], tenant_kinds: BOTH },
  { key: 'sms_whatsapp', label: 'SMS & WhatsApp delivery', feature_keys: ['sign.sms_delivery', 'sign.whatsapp_delivery'], tenant_kinds: BOTH },
  {
    key: 'recipient_verification',
    label: 'Recipient verification (SMS, ID, knowledge-based)',
    feature_keys: ['sign.sms_otp', 'sign.id_verification', 'sign.kba'],
    tenant_kinds: BOTH,
  },
  { key: 'branding', label: 'Branding', feature_keys: ['sign.branding'], tenant_kinds: BOTH },
  { key: 'custom_domain', label: 'Custom domain & white label', feature_keys: ['sign.custom_domain'], tenant_kinds: BOTH },
  { key: 'ai', label: 'AI summary & assistant', feature_keys: ['sign.ai_assist_summary'], tenant_kinds: BOTH },
  { key: 'reports', label: 'Reports', feature_keys: ['sign.reports'], tenant_kinds: BUSINESS },
  { key: 'payments', label: 'Payment collection', feature_keys: ['sign.payments'], tenant_kinds: BOTH },
  {
    key: 'advanced_signatures',
    label: 'Advanced, qualified & witness signatures',
    feature_keys: ['sign.qes', 'sign.witness_signing'],
    tenant_kinds: BOTH,
  },
  { key: 'delegate_signing', label: 'Delegate signing', feature_keys: ['sign.delegate_signing'], tenant_kinds: BUSINESS },
  { key: 'timestamping', label: 'Timestamping', feature_keys: ['sign.trusted_timestamp'], tenant_kinds: BOTH },
  { key: 'stamp_duty', label: 'Stamp duty payment', feature_keys: ['sign.india_estamp'], tenant_kinds: BOTH },
  { key: 'sdks', label: 'SDKs', feature_keys: [], tenant_kinds: BOTH },
  { key: 'custom_roles', label: 'Custom roles', feature_keys: ['sign.custom_roles'], tenant_kinds: BUSINESS },
  { key: 'priority_support', label: 'Priority support', feature_keys: [], tenant_kinds: BOTH },
];

export interface ComingSoonItem {
  key: string;
  label: string;
}

/**
 * R-2 — the only rule: an entry is "coming soon" while it has no feature key, or while any of its keys
 * is not AVAILABLE. Filtered by the caller's tenant kind (K-D1); null kind lists every entry.
 */
export function signComingSoon(
  kind: RoadmapTenantKind | null,
  registry: Readonly<Record<string, FeatureAvailability>> = FEATURE_AVAILABILITY,
  roadmap: readonly SignRoadmapEntry[] = SIGN_ROADMAP,
): ComingSoonItem[] {
  return roadmap
    .filter((e) => kind === null || e.tenant_kinds.includes(kind))
    .filter((e) => e.feature_keys.length === 0 || e.feature_keys.some((k) => !isFeatureAvailable(k, registry)))
    .map((e) => ({ key: e.key, label: e.label }));
}

/** R-4 — the one set of names for a plan's features (replaces the web and app maps). */
export const SIGN_FEATURE_LABELS: Readonly<Record<string, string>> = {
  'sign.envelopes': 'Sending documents for signature',
  'sign.storage_bytes': 'Storage',
  'sign.team_collaboration': 'Team collaboration',
  'sign.in_person_signing': 'In-person signing',
  'sign.templates': 'Templates',
  'sign.forms': 'Forms',
  'sign.ai_assist_summary': 'AI assist summary',
  'sign.advanced_analytics': 'Advanced analytics',
  'sign.reports': 'Reports',
  'sign.custom_domain': 'Custom domain',
  'sign.branding': 'Your logo on signing emails',
  'sign.custom_roles': 'Custom roles',
  'sign.trusted_timestamp': 'Timestamping',
  'sign.witness_signing': 'Witness signing',
  'sign.delegate_signing': 'Delegate signing',
  'sign.correct_envelope': 'Correct sent documents',
  'sign.access_code': 'Access codes for signers',
  'sign.sms_delivery': 'SMS delivery',
  'sign.whatsapp_delivery': 'WhatsApp delivery',
  'sign.sms_otp': 'SMS signer verification',
  'sign.email_otp': 'Email signer verification',
  'sign.id_verification': 'ID verification',
  'sign.kba': 'Knowledge-based verification',
  'sign.payments': 'Payment collection',
  'sign.document_seal': 'Document seal',
  'sign.qes': 'Qualified signatures',
  'sign.india_estamp': 'Stamp duty payment',
  'sign.cloud_google_drive': 'Google Drive',
  'sign.cloud_onedrive': 'OneDrive',
  'sign.cloud_dropbox': 'Dropbox',
  'sign.cloud_box': 'Box',
  'sign.cloud_sharepoint': 'SharePoint',
  'sign.api': 'API access',
  'sign.webhooks': 'Webhooks',
  'sign.mcp': 'AI assistant connections (MCP)',
  'sign.bulk_send': 'Bulk send',
  'sign.reminders': 'Reminders',
};

/** A feature key's display name: the list above, else a readable form of the key (server side only). */
export function featureLabel(key: string): string {
  const known = SIGN_FEATURE_LABELS[key];
  if (known !== undefined) return known;
  const s = key.replace(/^[a-z]+\./, '').replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * R-4 — D-4 HOLD (moved from the app's plans model): no AI feature is ever shown as included in a plan,
 * whatever its switch says. It does not affect the "coming soon" card (K-D2).
 */
export function advertisingHeld(featureKey: string): boolean {
  return /(^|\.)ai[_.]/.test(featureKey);
}

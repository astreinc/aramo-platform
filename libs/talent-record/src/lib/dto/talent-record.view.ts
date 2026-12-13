// TalentRecordView — read projection for a TalentRecord row.
//
// R10 invariant: this DTO carries identity + contact + recruiter notes
// ONLY. There is NO portal-forbidden numeric / ordinal field. Test
// ats-batch3-talent-record-attachment.integration.spec.ts asserts this
// structurally at runtime.
//
// 4e-rest: the former identity-link column was DROPPED from this view (the
// link is now cluster-only). The record's cluster linkage (cluster_id) is a
// cross-tenant id and is DELIBERATELY NOT exposed on this or any other
// tenant-visible surface — link STATE is read via GET /:id/link
// (TalentLinkView.is_linked), never as a raw id here.
import type {
  AvailabilityStatus,
  EngagementType,
  WorkAuthorization,
} from './stated-fields.js';

export interface TalentRecordView {
  id: string;
  tenant_id: string;
  site_id: string | null;
  first_name: string;
  last_name: string;
  email1: string | null;
  email2: string | null;
  phone_home: string | null;
  phone_cell: string | null;
  phone_work: string | null;
  address: string | null;
  address2: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  country: string; // B2 — ISO-3166 alpha-2, defaults 'US' for all talent
  source: string | null;
  key_skills: string | null;
  current_employer: string | null;
  current_pay: string | null;
  desired_pay: string | null;
  date_available: string | null;
  can_relocate: boolean;
  is_hot: boolean;
  notes: string | null;
  web_site: string | null;
  best_time_to_call: string | null;
  title: string | null; // B1 — professional title (most-recent role); resume-proposed
  // Talent-stated categorical fields (stated-fields amendment §4). Closed
  // vocabularies; null = not captured (availability also has an explicit
  // 'unknown' member — distinct from null at the data layer).
  availability_status: AvailabilityStatus | null;
  engagement_type: EngagementType | null;
  work_authorization: WorkAuthorization | null;
  owner_id: string | null;
  entered_by_id: string | null;
  created_at: string;
  updated_at: string;

  // Segment 3 — list-response enrichment (COMPOSED in apps/ats-service, never stored;
  // optional so the lib's own reads + unit tests stay byte-identical). The
  // talent-record lib does not own these — it carries neutral shapes so it
  // imports nothing from libs/activity, libs/consent, or libs/pipeline.
  //   last_activity_at: most-recent activity timestamp (ISO), or null.
  //   consent_summary:  3-value contact-consent summary (do_not_contact when
  //                     unlinked/no grant); null only on un-enriched paths.
  //   current_stage:    most-advanced ACTIVE pipeline stage (+ which req), or
  //                     null = "none" (in no active pipeline).
  last_activity_at?: string | null;
  consent_summary?: 'contactable' | 'expiring_lt_30d' | 'do_not_contact' | null;
  current_stage?: { stage: string; requisition_id: string } | null;
  // CRM-4 — authoritative last CONTACT (Communications real-contact ∪ Activity
  // call/email_logged), MAX by occurred_at; null ⇒ "Never". NOT last_activity_at
  // (type-blind). Composed in apps/ats-service enrichment; neutral shape here.
  last_contact?: { occurred_at: string; channel: 'Call' | 'Email'; actor_id: string | null } | null;

  // Search PR-2 — the resume-content-match excerpt (ts_headline over the
  // REDACTED resume text — D2 snippet, never an SSN). Present ONLY on items
  // returned by the ?resume_q= content-search path; OMITTED (undefined) on
  // every other read, so a normal list response is byte-identical to today
  // (backward-compat). NOT a portal-forbidden numeric/ordinal field (R10).
  resume_snippet?: string | null;

  // TR-2a-B3a (DDR-3 §3) — record supersession metadata. Present ONLY on the
  // record-DETAIL read (findById), OMITTED (undefined) on list/search so those
  // responses stay byte-identical AND are already live-only (a listed record is
  // always live, so the metadata would be constant noise). On a stale detail
  // link the consumer sees record_status='superseded' + superseded_by_record_id
  // pointing at the surviving record — the API surface tells it where the
  // survivor is (informative resolution). NOT a portal-forbidden numeric/ordinal
  // field (R10) — record_status is a closed vocab string.
  record_status?: 'live' | 'superseded';
  superseded_by_record_id?: string | null;
  superseded_at?: string | null;

  // B5 — recruiting-readiness. A DERIVED boolean (never a number, R10) composed
  // on the record-DETAIL read from the record's own state (contact presence,
  // work authorization, live record_status). Present ONLY on findById;
  // OMITTED on list/search so those stay byte-identical. "Recruiting ready" in the
  // Talent-Detail header badge derives from this.
  recruiting_ready?: boolean;
}

import type { PrivacyChannel, PrivacyProduct, PrivacyRequestStatus, PrivacyRequestType, PrivacySubjectKind } from '@aramo/identity-contracts';

// D-7(b) R-8 (S7) — TEST-ONLY: the stored privacy-request shape the unit specs' org-service doubles
// (@aramo/org-connections orgPrivacyFrom) answer from — org-service's own record (dates as Date, the contact
// email protected), which orgPrivacyFrom maps to the OrgPrivacyRequestV1 wire shape. A local structural type,
// so no sign-service spec imports the org-owned library for it.
export interface PrivacyRequestRecord {
  id: string;
  reference: string;
  product: PrivacyProduct;
  request_type: PrivacyRequestType;
  subject_kind: PrivacySubjectKind;
  channel: PrivacyChannel;
  status: PrivacyRequestStatus;
  subject_user_id: string | null;
  subject_tenant_id: string | null;
  referred_tenant_id: string | null;
  contact_email_hash: string | null;
  contact_email_ciphertext: string | null;
  due_at: Date;
  assigned_operator_id: string | null;
  inventory: Record<string, unknown> | null;
  completion_evidence: Record<string, unknown> | null;
  outcome_code: string | null;
  outcome_text: string | null;
  identity_validated_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

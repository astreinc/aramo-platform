# Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED, A3-6 "Infrastructure"
# and D-4 (one bucket per service; each service's IAM reaches only its own bucket).
#
# AUTHORED, NOT APPLIED. Terraform runs from the Mac only (never from the box), by the PO, in the
# A3 cut-over window (doc/runbooks/RELEASE-box.md, "ONE-TIME: Documents Amendment A3 cut-over").
#
# What this file creates:
#   - aramo-prod-documents-use1: documents-service's OWN bucket (template assets, tenant logos,
#     fixed-form PDFs, the SOURCE_PDF template assets the A3-6 copy job converts). Versioned,
#     SSE-KMS with its own key (rotation on), all four public-access-block flags,
#     BucketOwnerEnforced, a TLS-only policy and a Deny on version deletion and configuration
#     changes for every principal except the break-glass principal (the résumé-bucket RM-3 shape).
#     No lifecycle rule (template assets are never expired).
#   - the IAM user aramo-documents-prod (documents-service only) and its inline policy: object
#     read/write in the documents bucket and use of its key, nothing else. NO access key here (a
#     key created by Terraform would put the secret into state): create it out-of-band
#     (`aws iam create-access-key --user-name aramo-documents-prod`) and stage it into the box .env
#     as DOCUMENTS_AWS_ACCESS_KEY_ID / DOCUMENTS_AWS_SECRET_ACCESS_KEY.
#   - OPTIONAL, window-only (var.a3_cutover_ats_delete_enabled, default false): an inline policy on
#     the existing API principal (aramo-api-prod, the ATS principal) allowing s3:DeleteObject on the
#     two ATS-bucket prefixes the copy job's --delete clears (documents/* and esign/source/*). On the
#     versioned résumé bucket a plain DeleteObject writes a delete marker (recoverable);
#     DeleteObjectVersion stays denied by the bucket policy (resume-bucket-import.tf). Set true for
#     the delete step only, apply, run --delete, set false, apply again.
#
# aramo-api-prod gets NO access to the documents bucket or its key; aramo-documents-prod gets none
# to the ATS (résumé) bucket or the Sign bucket. The Sign bucket and its principal are
# sign-artifacts.tf (SX-2), unchanged here.

locals {
  documents_bucket_arn = "arn:aws:s3:::${var.documents_bucket_name}"
  documents_s3_via     = "s3.${var.aws_region}.amazonaws.com"
}

# ── The documents-service principal ─────────────────────────────────────────────
resource "aws_iam_user" "documents" {
  name = var.documents_iam_user_name

  tags = {
    Role = "documents-service"
  }
}

data "aws_iam_policy_document" "documents_user" {
  statement {
    sid       = "DocumentsBucketObjectReadWrite"
    effect    = "Allow"
    actions   = ["s3:PutObject", "s3:GetObject"]
    resources = ["${local.documents_bucket_arn}/*"]
  }

  # A HEAD / GET of a missing key answers 404 (not 403) only with ListBucket.
  statement {
    sid       = "DocumentsBucketList"
    effect    = "Allow"
    actions   = ["s3:ListBucket"]
    resources = [local.documents_bucket_arn]
  }

  statement {
    sid       = "DocumentsKmsDataKeyUse"
    effect    = "Allow"
    actions   = ["kms:GenerateDataKey", "kms:Decrypt"]
    resources = [aws_kms_key.documents.arn]
  }

  statement {
    sid    = "DocumentsNeverChangesBucketConfig"
    effect = "Deny"
    actions = [
      "s3:PutBucketVersioning",
      "s3:PutLifecycleConfiguration",
      "s3:PutBucketPolicy",
      "s3:DeleteObjectVersion",
    ]
    resources = [local.documents_bucket_arn, "${local.documents_bucket_arn}/*"]
  }
}

resource "aws_iam_user_policy" "documents" {
  name   = "${var.documents_iam_user_name}-bucket"
  user   = aws_iam_user.documents.name
  policy = data.aws_iam_policy_document.documents_user.json
}

# ── Bucket key: dedicated symmetric key, rotation on ────────────────────────────
# No account-root statement: IAM cannot delegate use of this key to any other principal.
data "aws_iam_policy_document" "documents_kms" {
  statement {
    sid    = "BreakGlassAdministersTheKey"
    effect = "Allow"
    principals {
      type        = "AWS"
      identifiers = [var.break_glass_principal_arn]
    }
    actions   = local.kms_admin_actions
    resources = ["*"]
  }

  statement {
    sid    = "BreakGlassDecryptsThroughS3"
    effect = "Allow"
    principals {
      type        = "AWS"
      identifiers = [var.break_glass_principal_arn]
    }
    actions   = ["kms:Decrypt"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = [local.documents_s3_via]
    }
  }

  statement {
    sid    = "DocumentsServiceUsesTheKeyThroughS3"
    effect = "Allow"
    principals {
      type        = "AWS"
      identifiers = [aws_iam_user.documents.arn]
    }
    actions   = ["kms:GenerateDataKey", "kms:Decrypt"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = [local.documents_s3_via]
    }
  }
}

resource "aws_kms_key" "documents" {
  description             = "Aramo documents-service template bucket SSE-KMS (Documents Amendment A3 D-4)"
  key_usage               = "ENCRYPT_DECRYPT"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  policy                  = data.aws_iam_policy_document.documents_kms.json

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_kms_alias" "documents" {
  name          = var.documents_kms_alias
  target_key_id = aws_kms_key.documents.key_id
}

# ── The documents bucket ────────────────────────────────────────────────────────
resource "aws_s3_bucket" "documents" {
  bucket = var.documents_bucket_name

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_ownership_controls" "documents" {
  bucket = aws_s3_bucket.documents.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_public_access_block" "documents" {
  bucket                  = aws_s3_bucket.documents.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "documents" {
  bucket = aws_s3_bucket.documents.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "documents" {
  bucket = aws_s3_bucket.documents.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.documents.arn
    }
    bucket_key_enabled = true
  }
}

data "aws_iam_policy_document" "documents_bucket" {
  statement {
    sid    = "DenyInsecureTransport"
    effect = "Deny"
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    actions   = ["s3:*"]
    resources = [local.documents_bucket_arn, "${local.documents_bucket_arn}/*"]
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }

  statement {
    sid    = "DenyVersionDeletionAndConfigChangesExceptBreakGlass"
    effect = "Deny"
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    actions = [
      "s3:DeleteObjectVersion",
      "s3:PutBucketVersioning",
      "s3:PutLifecycleConfiguration",
      "s3:PutBucketObjectLockConfiguration",
      "s3:PutBucketPolicy",
    ]
    resources = [local.documents_bucket_arn, "${local.documents_bucket_arn}/*"]
    condition {
      test     = "ArnNotEquals"
      variable = "aws:PrincipalArn"
      values   = [var.break_glass_principal_arn]
    }
  }
}

resource "aws_s3_bucket_policy" "documents" {
  bucket = aws_s3_bucket.documents.id
  policy = data.aws_iam_policy_document.documents_bucket.json

  depends_on = [aws_s3_bucket_public_access_block.documents]
}

# ── A3-6 --delete, window only: the ATS principal may write delete markers on the two moved prefixes ──
data "aws_iam_policy_document" "a3_cutover_ats_delete" {
  statement {
    sid     = "A3CutoverDeleteMovedObjects"
    effect  = "Allow"
    actions = ["s3:DeleteObject"]
    resources = [
      "${local.resumes_bucket_arn}/documents/*",
      "${local.resumes_bucket_arn}/esign/source/*",
    ]
  }
}

resource "aws_iam_user_policy" "a3_cutover_ats_delete" {
  count  = var.a3_cutover_ats_delete_enabled ? 1 : 0
  name   = "a3-cutover-ats-delete-window"
  user   = var.api_iam_user_name
  policy = data.aws_iam_policy_document.a3_cutover_ats_delete.json
}

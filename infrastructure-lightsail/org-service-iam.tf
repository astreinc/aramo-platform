# Aramo-Org-Microsoft-SharePoint-Phase-3-Amendment-A2-Close-Out-v1_1-LOCKED, A2-4 (v1.1) — org-service's
# OWN AWS principal (closes G-1, G-6). org-service runs on exactly one AWS credential, this user's; it
# no longer receives the box-wide key (docker-compose.prod.yml passes ORG_AWS_ACCESS_KEY_ID /
# ORG_AWS_SECRET_ACCESS_KEY as its AWS_* pair).
#
# AUTHORED, NOT APPLIED. Terraform runs from the Mac only (never from the box), by the PO
# (directive §4). Expected plan: exactly 2 additions (aws_iam_user.org, aws_iam_user_policy.org).
#
# The policy grants exactly org-service's three AWS jobs:
#   1. the "Aramo" app certificate: secretsmanager:GetSecretValue / DescribeSecret on
#      aramo/<secrets_env>/org/* only (apps/org-service/src/app/microsoft/microsoft-app-credential.source.ts);
#   2. tenant-user administration in the Cognito TENANT pool: only the cognito-idp actions
#      org-service's own code paths call, derived from its module graph (not from the box user's list):
#        AdminDisableUser  — TenantUserLifecycleService disable (libs/identity/src/lib/tenant-user/tenant-user-lifecycle.service.ts:367
#                            → TenantCognitoAdapter libs/identity/src/lib/tenant-user/tenant-cognito.adapter.ts:111)
#        AdminEnableUser   — TenantUserLifecycleService re-enable (tenant-user-lifecycle.service.ts:748
#                            → tenant-cognito.adapter.ts:123)
#      The pool id is a variable (org_cognito_tenant_user_pool_id), never a literal;
#   3. invitation mail: ses:SendEmail / ses:SendRawEmail on the verified identity (the
#      ses-mailer-iam.json precedent). The mailer sends with no configuration set
#      (libs/mailer/src/lib/ses-mailer.adapter.ts:47), so none is granted;
#   4. SIGNUP-SMS-ORG-1 (LOCKED c7ec0497) D-2 (a) — the signup verification text: sms-voice:SendTextMessage
#      on the ONE registered Aramo origination identity (and its configuration set, when one is used) only
#      (apps/org-service/src/app/signup/org-signup-sms-sender.ts). The statement exists only once
#      org_sms_origination_identity_arn is set (required before SMS is enabled; unset = today's policy, no change).
#
# NO access key here (a key created by Terraform would put the secret into state): create it
# out-of-band (`aws iam create-access-key --user-name <org_iam_user_name output>`) and stage it on the
# box as ORG_AWS_ACCESS_KEY_ID / ORG_AWS_SECRET_ACCESS_KEY.
#
# The box-wide policy (main.tf) and the box user's Cognito grant (resume-bucket-import.tf) are NOT
# changed here: ats-service still uses them (their shrink belongs to the API-SPLIT program).

variable "org_iam_user_name" {
  description = "IAM user used ONLY by org-service (Org Phase 3 Amendment A2-4 v1.1). Its access key is created out-of-band, never in Terraform state."
  type        = string
  default     = "aramo-org-prod"
}

variable "org_cognito_tenant_user_pool_id" {
  description = "The Cognito TENANT user pool id org-service administers (the box's AUTH_COGNITO_TENANT_USER_POOL_ID). Required: set it in terraform.tfvars; never written as a literal in the policy."
  type        = string

  validation {
    condition     = can(regex("^[a-z]{2}-[a-z]+-[0-9]_[0-9A-Za-z]+$", var.org_cognito_tenant_user_pool_id))
    error_message = "org_cognito_tenant_user_pool_id must be a Cognito user pool id (<region>_<id>)."
  }
}

variable "org_ses_identity" {
  description = "The SES verified identity org-service sends invitation mail from (the domain of SES_FROM_ADDRESS)."
  type        = string
  default     = "aramo.ai"
}

variable "org_ses_from_address" {
  description = "The one sender org-service may use: the box's SES_FROM_ADDRESS (ses:FromAddress condition, the ses-mailer-iam.json precedent). No default: set it in terraform.tfvars."
  type        = string

  validation {
    condition     = can(regex("^[^@\\s]+@[^@\\s]+$", var.org_ses_from_address))
    error_message = "org_ses_from_address must be one email address (the box's SES_FROM_ADDRESS)."
  }
}

variable "org_sms_origination_identity_arn" {
  description = "SIGNUP-SMS-ORG-1 D-2 (a): the ARN of the Aramo 10DLC origination identity (sms-voice phone-number or pool) org-service texts signup codes from — the SAME identity sign-service uses (R-3). Empty = no SMS permission (SMS not yet enabled). Required before SIGN_SIGNUP_PHONE_VERIFY=1."
  type        = string
  default     = ""

  validation {
    condition     = var.org_sms_origination_identity_arn == "" || can(regex("^arn:aws:sms-voice:[a-z0-9-]+:[0-9]{12}:(phone-number|pool)/[A-Za-z0-9_-]+$", var.org_sms_origination_identity_arn))
    error_message = "org_sms_origination_identity_arn must be empty or an sms-voice phone-number / pool ARN."
  }
}

variable "org_sms_configuration_set_arn" {
  description = "SIGNUP-SMS-ORG-1 D-2 (a): the ARN of the sms-voice configuration set org-service sends with (ORG_SMS_AWS_CONFIGURATION_SET). Empty = none used."
  type        = string
  default     = ""

  validation {
    condition     = var.org_sms_configuration_set_arn == "" || can(regex("^arn:aws:sms-voice:[a-z0-9-]+:[0-9]{12}:configuration-set/[A-Za-z0-9_-]+$", var.org_sms_configuration_set_arn))
    error_message = "org_sms_configuration_set_arn must be empty or an sms-voice configuration-set ARN."
  }
}

locals {
  org_account_id    = data.aws_caller_identity.current.account_id
  org_sms_resources = compact([var.org_sms_origination_identity_arn, var.org_sms_configuration_set_arn])
}

resource "aws_iam_user" "org" {
  name = var.org_iam_user_name

  tags = {
    Role = "org-service"
  }
}

data "aws_iam_policy_document" "org_user" {
  statement {
    sid       = "OrgAppCertificateRead"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"]
    resources = ["arn:aws:secretsmanager:${var.aws_region}:${local.org_account_id}:secret:aramo/${var.secrets_env}/org/*"]
  }

  statement {
    sid       = "OrgTenantPoolUserAdmin"
    effect    = "Allow"
    actions   = ["cognito-idp:AdminDisableUser", "cognito-idp:AdminEnableUser"]
    resources = ["arn:aws:cognito-idp:${var.aws_region}:${local.org_account_id}:userpool/${var.org_cognito_tenant_user_pool_id}"]
  }

  statement {
    sid       = "OrgInvitationMail"
    effect    = "Allow"
    actions   = ["ses:SendEmail", "ses:SendRawEmail"]
    resources = ["arn:aws:ses:${var.aws_region}:${local.org_account_id}:identity/${var.org_ses_identity}"]

    condition {
      test     = "StringEquals"
      variable = "ses:FromAddress"
      values   = [var.org_ses_from_address]
    }
  }

  dynamic "statement" {
    for_each = var.org_sms_origination_identity_arn == "" ? [] : [1]
    content {
      sid       = "OrgSignupVerificationText"
      effect    = "Allow"
      actions   = ["sms-voice:SendTextMessage"]
      resources = local.org_sms_resources
    }
  }
}

resource "aws_iam_user_policy" "org" {
  name   = "${var.org_iam_user_name}-own"
  user   = aws_iam_user.org.name
  policy = data.aws_iam_policy_document.org_user.json
}

output "org_iam_user_name" {
  description = "The org-service IAM user. Create its access key out-of-band; stage it as ORG_AWS_ACCESS_KEY_ID / ORG_AWS_SECRET_ACCESS_KEY."
  value       = aws_iam_user.org.name
}

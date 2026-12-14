variable "aws_region" {
  description = "AWS region for the single-box resources. Lightsail bundle/blueprint ids below are us-east-1 ids."
  type        = string
  default     = "us-east-1"
}

variable "availability_zone" {
  description = "Lightsail AZ for the instance (must be in aws_region)."
  type        = string
  default     = "us-east-1a"
}

# --- The box ----------------------------------------------------------------

variable "instance_name" {
  description = "Lightsail instance name. Was 'astre-aramo-prod' (medium_3_0); 2026-10-07 resized to 8GB — Lightsail has no in-place resize, so the box was snapshot→recreated as 'astre-aramo-prod-8gb' (the name can't be reused while the old instance exists). The static IP name is now decoupled (var.static_ip_name) so this rename does NOT churn the IP."
  type        = string
  default     = "astre-aramo-prod-8gb"
}

# Static IP name is DECOUPLED from instance_name (2026-10-07 resize): the IP
# resource 'astre-aramo-prod-ip' (32.194.54.33) + its Route53 A records must
# survive an instance rename. If this stayed "${instance_name}-ip", renaming the
# instance would destroy/recreate the static IP — releasing 32.194.54.33.
variable "static_ip_name" {
  description = "Lightsail static IP name (stable across instance rename/resize)."
  type        = string
  default     = "astre-aramo-prod-ip"
}

variable "bundle_id" {
  description = "Lightsail bundle (sizing). large_3_0 = 2 vCPU / 8 GB / 160 GB SSD / 5 TB transfer, dual-stack with a public IPv4 (2026-10-07 resize from medium_3_0 = 4 GB). The IPv4 matters: the static IP + Route 53 A record are IPv4."
  type        = string
  default     = "large_3_0"
}

variable "blueprint_id" {
  description = "Lightsail OS blueprint. ubuntu_24_04 = a CLEAN Ubuntu 24.04 LTS (recon §A.2) — deliberately NOT the OpenCATS image the existing opencats-astreinc box runs."
  type        = string
  default     = "ubuntu_24_04"
}

# --- SSH key (no private key in state) --------------------------------------

variable "key_pair_name" {
  description = "Name for the Lightsail key pair this root manages."
  type        = string
  default     = "astre-aramo-prod-key"
}

variable "ssh_public_key" {
  description = "The PUBLIC half of the PO's SSH key (ssh-ed25519 / ssh-rsa ...). Importing the public key means Lightsail does NOT generate (and Terraform does NOT store) a private key — no secret in state. Generate the pair out-of-band: `ssh-keygen -t ed25519 -f astre-aramo-prod` and paste the .pub contents here."
  type        = string
}

# --- Firewall ---------------------------------------------------------------

variable "ssh_source_cidr" {
  description = "CIDR allowed to reach SSH (port 22). Restrict to the PO's source IP (e.g. \"203.0.113.7/32\") — NEVER 0.0.0.0/0. 80/443 are open to the world; Postgres/Redis are never opened (container-internal)."
  type        = string
  validation {
    condition     = var.ssh_source_cidr != "0.0.0.0/0" && var.ssh_source_cidr != "::/0"
    error_message = "ssh_source_cidr must not be world-open. Set it to the PO's /32 source IP."
  }
}

# --- DNS --------------------------------------------------------------------

variable "app_fqdn" {
  description = "The FQDN to point at the box (an A record in the aramo.ai zone)."
  type        = string
  default     = "astre.aramo.ai"
}

variable "dns_zone_name" {
  description = "The Route 53 hosted-zone name to create the A record in (recon §A.4: aramo.ai is in this account, public, Z036386539U6ZS64ATYDK)."
  type        = string
  default     = "aramo.ai"
}

variable "dns_record_ttl" {
  description = "TTL (seconds) for the A record. Short, so a box re-IP propagates quickly."
  type        = number
  default     = 300
}

# T2-F1-H1 — parallel-box safety switch. When true (the default, so the existing
# single-box environment is UNCHANGED), this root manages the production A
# records (app + wildcard) pointing at its own static IP. A parallel NEW box is
# provisioned with manage_dns=false so its apply creates compute/static-IP/
# firewall ONLY and NEVER touches the live production Route 53 records — the DNS
# repoint stays a separate, explicit, Terraform-governed cutover step (C6).
variable "manage_dns" {
  description = "If true (default), manage the production A records (app + wildcard) → own static IP. Set false when standing up a parallel box so provisioning performs NO Route 53 create/update/delete; the DNS cutover is a separate governed step."
  type        = bool
  default     = true
}

variable "manage_api_secrets_policy" {
  description = "If true, attach the Secrets Manager read/write inline policy to the pre-existing API IAM user (COMM-C2B connector app-credential + per-recruiter delegated token custody). The user itself and its access key are provisioned out-of-band (never in TF state)."
  type        = bool
  default     = true
}

variable "api_iam_user_name" {
  description = "Name of the pre-existing IAM user the API container authenticates as (its static access key is supplied out-of-band via the box env, never in TF state). The Secrets Manager inline policy is attached to this user by name."
  type        = string
  default     = "aramo-api-prod"
}

variable "secrets_env" {
  description = "ARAMO_ENV segment used in the aramo/<env>/... Secrets Manager id namespace; scopes the API's SM policy to this environment's connector + delegated secrets."
  type        = string
  default     = "prod"
}

# --- Aramo Sign artifact custody (SX-2) and résumé bucket guard (SX-3) -------

variable "break_glass_principal_arn" {
  description = "The ONE principal exempt from the custody Denies on the Sign artifact bucket, its audit-log bucket and the résumé bucket (version deletion, governance bypass, versioning/Object Lock/lifecycle/policy changes), and the administrator of the two Sign KMS keys. Defaults to the current admin IAM user; Terraform applies to these buckets must run as this principal. Replace with a dedicated break-glass role when one exists."
  type        = string
  default     = "arn:aws:iam::472534873684:user/purush"

  validation {
    condition     = can(regex("^arn:aws:iam::[0-9]{12}:(user|role)/.+$", var.break_glass_principal_arn))
    error_message = "break_glass_principal_arn must be an IAM user or role ARN."
  }
}

variable "sign_artifacts_bucket_name" {
  description = "The dedicated Sign executed-artifact bucket (SX-2 item 1)."
  type        = string
  default     = "aramo-prod-sign-artifacts-use1"
}

variable "sign_artifacts_kms_alias" {
  description = "Alias of the Sign artifact bucket's dedicated SSE-KMS key."
  type        = string
  default     = "alias/aramo-prod-sign-artifacts"
}

variable "sign_iam_user_name" {
  description = "IAM user used ONLY by sign-service (SX-2 item 6). Its access key is created out-of-band at the credential-switch checkpoint, never in Terraform state."
  type        = string
  default     = "aramo-sign-prod"
}

# LC-1: no guessed default. null = no Object Lock configuration rule on the bucket
# (no default retention). A value is set only after its Legal/PO disposition.
variable "sign_artifacts_default_retention_days" {
  description = "Bucket-level DEFAULT Object Lock retention (GOVERNANCE mode) in days for the Sign artifact bucket. null (default) = no default retention (LC-1). Production activation needs a separate Legal/PO disposition; note a bucket default would also cover source objects (SX-2 item 5 expects per-object retention instead)."
  type        = number
  default     = null
  nullable    = true

  validation {
    condition     = var.sign_artifacts_default_retention_days == null ? true : (var.sign_artifacts_default_retention_days >= 1 && floor(var.sign_artifacts_default_retention_days) == var.sign_artifacts_default_retention_days)
    error_message = "sign_artifacts_default_retention_days, when set, must be a positive whole number of days."
  }
}

variable "sign_audit_log_bucket_name" {
  description = "The separate bucket the Sign audit trail delivers to (SX-2 item 3)."
  type        = string
  default     = "aramo-prod-sign-audit-logs-use1"
}

variable "sign_audit_trail_name" {
  description = "CloudTrail trail name: management events + S3 WRITE data events for the Sign artifact bucket."
  type        = string
  default     = "aramo-prod-sign-audit"
}

# --- Documents Amendment A3 (D-4 / A3-6): documents-service's own bucket ------

variable "documents_bucket_name" {
  description = "documents-service's OWN bucket (template assets, tenant logos, fixed-form PDFs) — Documents Amendment A3 D-4. The box .env DOCUMENTS_BUCKET carries this name."
  type        = string
  default     = "aramo-prod-documents-use1"
}

variable "documents_kms_alias" {
  description = "Alias of the documents bucket's dedicated SSE-KMS key."
  type        = string
  default     = "alias/aramo-prod-documents"
}

variable "documents_iam_user_name" {
  description = "IAM user used ONLY by documents-service (and by the A3-6 copy job for the documents bucket). Its access key is created out-of-band, never in Terraform state."
  type        = string
  default     = "aramo-documents-prod"
}

variable "a3_cutover_ats_delete_enabled" {
  description = "A3-6 --delete window only: when true, the API (ATS) principal may s3:DeleteObject (delete markers) under documents/* and esign/source/* in the résumé bucket. Default false; set true for the delete step, then back to false."
  type        = bool
  default     = false
}

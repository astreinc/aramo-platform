# Runbook — Talent RTBF / Erasure (complete chain-erase)

**Status:** operator procedure (go-live). **Owner:** platform/compliance on-call.
**Why this exists:** a verified right-to-be-forgotten request must reach EVERY
place a talent's data lives — not just the resume. Deleting a `TalentRecord`
cascades only its same-schema children (resume **text**, field provenance,
reconcile-contradiction); it does **not** touch the S3 resume **file**, the
`Attachment` rows, the ~20 cross-schema operational holders, the trust-side PII
(anchors, evidence payloads, verification rows), or the person's superseded
**husks** — all cross-schema UUID refs with no FK (Architecture §7.3). This
runbook closes the full gap. See the register entry in
[../go-live-known-limitations.md](../go-live-known-limitations.md) (Talent →
"RTBF / talent erasure") and [ADR-0007](../adr/Aramo-ADR-0007-Talent-RTBF-Anonymization-v1_0-LOCKED.md).

> **Preferred path — the `erase-talent` CLI (TR-15 B2, hardened by S2).** The
> procedure is automated by an admin command that runs the delete-pass below,
> child-before-parent, over the whole human:
> ```sh
> # DRY-RUN (default) — the would-delete inventory, the PREFLIGHT blockers and the
> # artifacts to purge; ZERO writes:
> node dist/apps/ats-service/src/talent-anchor/erase-talent.command.js <TENANT_ID> <TALENT_ID>
> # LIVE — requires --execute AND re-typing the id as a confirmation string:
> node dist/apps/ats-service/src/talent-anchor/erase-talent.command.js <TENANT_ID> <TALENT_ID> --execute <TALENT_ID>
> # RESUME — retry the object-storage purge of a STORAGE_PENDING run:
> node dist/apps/ats-service/src/talent-anchor/erase-talent.command.js <TENANT_ID> <TALENT_ID> --resume <TALENT_ID>
> ```
> **S2 — the CLI only reports what is true.** Exactly one outcome per run, each
> with its own exit code:
>
> | Outcome | Exit | Meaning |
> |---|---|---|
> | `COMPLETED` | 0 | Database pass committed AND every object-storage artifact verifiably purged (every version + delete-marker). The `consent.erased` marker is appended and `is_anonymized` is true — **only now**. |
> | `BLOCKED` | 2 | The PREFLIGHT found holders this erasure may not remove: a commercial/legal record or client talent restriction pending a PO/Legal retention class (`PENDING_PO_LEGAL`), a legal hold (`LEGAL_HOLD`), an interaction or document shared with another talent (`BLOCKED_SHARED`), an unpublished outbox event naming the talent (`PENDING_OUTBOX_DRAIN` — retry once it drains), or a holder no ruling classifies yet (`PENDING_CLASSIFICATION`). **Nothing was deleted.** Each blocker is printed with its holder, count and the authority it needs. |
> | `STORAGE_PENDING` | 3 | The database pass committed; some artifacts are not yet verifiably purged (e.g. missing `s3:ListBucketVersions` / `s3:DeleteObjectVersion`). **Not an erasure completion** — no marker, `is_anonymized` false. Fix the cause and run `--resume`. |
> | `FAILED` | 4 | The database pass rolled back (nothing was deleted), or no record / run exists. |
>
> The database pass is ONE transaction; object purge state is durable in
> `consent."TalentErasureRun"` / `consent."TalentErasureArtifact"` (an artifact's
> key is held only while its purge is pending). Re-running `--execute` or
> `--resume` is idempotent. The S3 purge is automated through the platform
> storage abstraction (`purgeObjectAllVersions`); Step 2 below remains the manual
> reference for an operator-run purge.

> **S2 LOCKED dispositions (ARAMO-S2-Talent-Erasure-Integrity-Amendment-v1.0-LOCKED).**
> The database pass opens its run through the SECURITY DEFINER entry point (it
> computes the authorized record set itself and arms the run for that ONE
> transaction); the append-only triggers then admit only the subject-bound
> operations below and keep rejecting everything else:
> - **DELETE (§3.1):** the talent's note events, document events + packet items
>   (documents of this talent only, not held / retained / in e-sign), requisition
>   résumé selections.
> - **RETAIN + REDACT + TOMBSTONE (§3.2):** `Pipeline`, `PipelineStatusHistory`
>   (note), `PipelineDisposition` (reason/note/source), `PipelineEntryProvenance`
>   (external ids, connection, initiator, metadata), `ClientSelectionProcess`,
>   `ClientSelectionEvent` (payload), `InterviewSession` (meeting link), and the
>   activity timeline of the talent's pipelines / interviews (notes cleared with the
>   RN-1 redaction columns). Each parent is re-pointed to one fresh tombstone per
>   (record, requisition) — never derived from the id, never stored — so every
>   (talent, requisition) report grain survives and nothing links across
>   requisitions. `PlacementProcess` is never tombstoned (commercial: blocks).
> - **Client talent restriction (§3.3):** the identifying link can be removed, but
>   every restriction BLOCKS until Legal records its retention class.
>
> **When a run is BLOCKED — the remediation per class** (nothing was changed; fix
> the cause and re-run the same `--execute`):
>
> | Class | Remediation |
> |---|---|
> | `LEGAL_HOLD` | Wait for the hold to be released by its owner; never override. |
> | `PENDING_PO_LEGAL` | Record the Legal retention decision for the named holder (restriction / offer / placement / submittal consumption / e-sign / document `retain_until`); until then the erasure stays blocked. |
> | `BLOCKED_SHARED` | Operator review of the named interaction or document (it also belongs to another talent); never partially erased. |
> | `PENDING_OUTBOX_DRAIN` | Wait for the outbox publisher to publish the named event(s), then re-run (published events are erased). |
> | `PENDING_CLASSIFICATION` | Escalate to the Architect / PO for a disposition of the named holder; no classification is made by the tool. |
> | `PENDING_EXTERNAL` | Aramo Sign could not be asked (network, credential). Check `SIGN_SERVICE_URL` and the `SIGN_ATS_CLIENT_ID` / `SIGN_ATS_CLIENT_SECRET` credential, then re-run. |
>
> **Aramo Sign data (Aramo-Sign-Domain-Isolation-Reconciliation-V1).** The CLI never
> reads or writes the `sign` schema. It asks Aramo Sign through the Sign-owned
> talent-erasure contract (`/v1/sign/s2s/talent-erasure/*` on sign-service,
> authenticated with the first-party aramo-ats Sign client credential the api
> container already holds). Sign's holders (an envelope over a talent document, an
> undelivered Sign event, a legal hold) join the preflight as `Aramo Sign: …`
> blockers and are re-asked immediately before COMMIT. After the database pass Sign
> erases its own replay caches and delivered events naming the talent. A run is
> `COMPLETED` only once Sign has confirmed this (`consent."TalentErasureRun".sign_erased_at`)
> and every artifact is purged. Otherwise it stays `STORAGE_PENDING` and `--resume`
> retries the Sign step. Envelopes, signers, signing events, executed documents and
> certificates are never touched.
>
> **Concurrency.** The pass serializes with application writes on the talent's
> identity (advisory locks taken by write-guard triggers and by the pass); writes
> that name an erased record id are refused afterwards.
>
> **Operator access.** Execute on the entry point is granted only to the NOLOGIN
> role `aramo_erasure_operator`; an operator login must be made a member of it
> (`GRANT aramo_erasure_operator TO <operator_login>`). A superuser connection
> bypasses grants by definition — run the CLI with an operator login, not the
> application's connection, once the database roles are separated.
>
> **External custody — never reported as erased.** `COMPLETED` covers Aramo
> custody only (the database and the platform object store). NOT erased by Aramo:
> Teams / Zoom recordings and provider-side transcripts (the client's or
> provider's tenant), Microsoft 365 mailbox copies and calendar items sent through
> Graph, LLM-provider request logs (provider terms), and the source ATS / VMS
> record behind an external id. Raise those with their custodians separately.

> Scope: this erases the ATS-side resume artifacts, every operational + trust-side
> PII holder, the person's husk chain, and the (TalentRecord-keyed) consent-event
> ledger. RETAINED as the append-only **record of process**: the consent audit
> stream (`audit."ConsentAuditEvent"`) and the merge-operation audit
> (`talent_trust."SubjectMergeOperation"`) and the scheduling audit
> (`audit."MeetingSchedulingAuditEvent"` — verified to hold only ids, times and
> statuses) — see the audit-retention note.

---

## The erasure inventory (what the delete-pass covers)

Two keys: the **record id** (ATS `TalentRecord.id`, plus every husk) and the
**subject id** (trust `ResolutionSubject.id`, plus every merged-cluster member).
Resolve them first (husk chain via `superseded_by_record_id`; cluster via
`ResolutionSubjectRef` + `merged_into_subject_id`), then delete in this order —
**child-before-parent** (Group B has real FKs and no cascades, so the order is
DB-enforced):

**Group A — operational holders (keyed by the record id):**
`submittal."TalentSubmittalEvent"` → `engagement."TalentEngagementEvent"` →
`examination."ExaminationOverride"` (event children first) →
`pipeline."TalentRequisitionResume"` (the pipeline itself is retained and
tombstoned — see S2 LOCKED dispositions above) → `submittal."TalentSubmittalRecord"` →
`evidence."TalentJobEvidencePackage"` → `engagement."TalentJobEngagement"` →
`examination."TalentJobExamination"` → the seven `talent_evidence.*` tables
(`TalentSkillEvidence`, `TalentWorkHistoryEntry`, `TalentContactMethod`,
`TalentRateExpectation`, `TalentWorkAuthorization`, `TalentDocument` [S3],
`TalentDerivedSnapshot`) → **`talent_evidence."TalentEducationEntry"` +
`"TalentCertificationEntry"`** (⚠ TR-15 B2 ADDITION — TR-7 B1 PII holders that are
NOT in the reconcile repoint set; a repoint-mirroring erase would leak them) →
`saved_list."SavedListEntry"` (`item_type='talent_record'`) →
`attachment."Attachment"` (`owner_type='talent'`, S3) → `activity."Activity"`
(`subject_type='talent_record'`) → `task."Task"` (`owner_type='talent_record'`) →
`consent."TalentConsentEvent"`. **Polymorphic discriminators are mandatory** —
note the drift: attachment uses `owner_type='talent'`, task/activity/saved-list
use `'talent_record'`.

**Group B — trust-side PII (keyed by the subject id; delete child-before-parent):**
`talent_trust."EvidenceEvent"` → `"EvidenceLink"` → `"EvidenceRecord"` →
`"SubjectAnchor"` (`normalized_value` is raw email/phone PII) → `"TrustState"` →
`"SubjectMatchAdvisory"` (match on either side) → `"VerificationRequest"` →
`"VerificationProposal"` → `"ResolutionSubjectRef"` → `"ResolutionSubject"` (LAST).

**Group C — the husk records (keyed by the record id):**
`talent_record."TalentRecord"` (every husk) — cascades `talent_resume_text` [S3],
`talent_record_field_provenance`, `talent_record_reconcile_contradiction`.

**S3 objects:** `attachment."Attachment".storage_key`,
`talent_evidence."TalentDocument".file_storage_ref`,
`talent_record."talent_resume_text".storage_key`.

**Then:** append the consent erasure marker (`audit."ConsentAuditEvent"`,
`event_type='consent.erased'`) — the retained record that erasure happened;
`is_anonymized` reads it and flips true.

**Identity-cluster last-reference purge (TR-2b B2b):** BEFORE the Group B delete,
the CLI captures the distinct `ref_id`s of the erased subjects'
`ref_type='PERSON_CLUSTER'` `ResolutionSubjectRef`s (they die in the generic
subject-keyed delete). AFTER the inventory, each captured `identity_index`
cluster is R4-liveness-checked **excluding** the erased subjects — a cluster still
referenced by another live tenant's subject SURVIVES; an **orphaned** cluster is
torn down by the one `purgeCluster` primitive (caller `erasure`): delete
`platform_trust."DormantLink"` → `identity_index."ClusterFingerprint"` →
`"PersonCluster"`, then null `ingestion."RawPayloadReference".resolved_cluster_id`
and `portal_identity."PortalUser".cluster_id`. **NO grace period on the erasure
path** (RTBF intent is explicit; D11) — unlike the daily lifecycle sweep's 30-day
orphan grace. A purged portal user re-links to a fresh cluster at their next
login (the login-time re-link). The dry-run reports the would-purge cluster
ids without purging.

---

## Manual SQL procedure (the CLI automates this; kept as the reference)

## Preconditions

- A **verified** erasure request (compliance gate — out of scope for this
  technical runbook; do not proceed without it).
- The **ATS `TalentRecord` id** (`talent_record.talent_record.id`) and its
  `tenant_id`. If you only have a name/email, resolve the id first via the
  recruiter console or a tenant-scoped DB read.
- DB read/write access to the `attachment` and `talent_record` schemas.
- AWS credentials with `s3:ListObjectVersions` + `s3:DeleteObject` +
  `s3:DeleteObjectVersion` on the resume bucket `aramo-<env>-resumes`.
  ⚠️ The app's runtime IAM policy intentionally has **no** DeleteObject — this
  deletion is an operator action with elevated credentials, not an app path.

Set the working variables (example):

```sh
ENV=prod                       # dev | staging | prod
BUCKET=aramo-$ENV-resumes
TALENT_ID=<the talent_record.id, a UUID>
TENANT_ID=<the tenant_id, a UUID>
```

---

## Step 1 — Locate the resume object key(s)

The S3 object key is the `Attachment.storage_key`. There is no S3 enumeration
by talent — the key lives in Postgres. Query the attachment rows for this
talent (note `owner_type='talent'`, the A4-wired enum):

```sql
SELECT id, storage_key, file_name, is_resume, created_at
FROM attachment."Attachment"
WHERE tenant_id = :TENANT_ID
  AND owner_type = 'talent'
  AND owner_id   = :TALENT_ID;
```

Record every `storage_key` returned (a talent may have multiple attachments;
`is_resume = true` marks resumes, but **erase all** the person's attachments for
a full RTBF). Keep this list — it is your deletion worklist and your audit
evidence.

## Step 2 — Delete the S3 object AND all versions

The bucket is **versioned** (recoverability for accidental delete). A plain
`aws s3 rm` only writes a delete-marker — the prior versions remain and the PII
is **not** erased. For RTBF you must delete every version + delete-marker of
each key.

For each `STORAGE_KEY` from Step 1:

```sh
KEY="<storage_key>"

# Enumerate every version + delete-marker for the key, then delete each.
aws s3api list-object-versions \
  --bucket "$BUCKET" --prefix "$KEY" \
  --query '{Objects: [].{Key:Key,VersionId:VersionId} || `[]`, DeleteMarkers: DeleteMarkers[].{Key:Key,VersionId:VersionId} || `[]`}' \
  --output json > /tmp/versions.json

# Delete object versions:
aws s3api list-object-versions --bucket "$BUCKET" --prefix "$KEY" \
  --query 'Versions[].{Key:Key,VersionId:VersionId}' --output json \
  | jq -c '.[]?' | while read -r v; do
      aws s3api delete-object --bucket "$BUCKET" \
        --key "$(echo "$v" | jq -r .Key)" \
        --version-id "$(echo "$v" | jq -r .VersionId)"
    done

# Delete the delete-markers:
aws s3api list-object-versions --bucket "$BUCKET" --prefix "$KEY" \
  --query 'DeleteMarkers[].{Key:Key,VersionId:VersionId}' --output json \
  | jq -c '.[]?' | while read -r v; do
      aws s3api delete-object --bucket "$BUCKET" \
        --key "$(echo "$v" | jq -r .Key)" \
        --version-id "$(echo "$v" | jq -r .VersionId)"
    done

# Verify the key is gone (expect empty Versions and DeleteMarkers):
aws s3api list-object-versions --bucket "$BUCKET" --prefix "$KEY" \
  --query '{V:Versions, D:DeleteMarkers}'
```

> Use an exact key prefix. If a `storage_key` is a prefix of another key, scope
> the match (e.g. confirm against the Step-1 list) so you do not over-delete.

## Step 3 — Delete the attachment rows

```sql
DELETE FROM attachment."Attachment"
WHERE tenant_id = :TENANT_ID
  AND owner_type = 'talent'
  AND owner_id   = :TALENT_ID;
```

## Step 4 — Delete the TalentRecord (cascades the resume text)

Prefer the API (`DELETE /v1/talent-records/:id`, scope `talent:delete`) so the
existing not-found/tenant checks apply. The resume-text row purges automatically
via the `ON DELETE CASCADE` FK (ADR-0015). If deleting directly in the DB:

```sql
DELETE FROM talent_record."TalentRecord"
WHERE tenant_id = :TENANT_ID AND id = :TALENT_ID;
-- talent_record.talent_resume_text cascades.
```

## Step 5 — Erase the consent-event ledger (Step-5 consent re-key)

The consent ledger is now keyed by `TalentRecord.id` (the same `:TALENT_ID` as
Step 4), so it is directly addressable here. It lives in a SEPARATE
schema/datasource with a UUID-only, no-FK cross-schema reference (Architecture
§7.3), so the Step-4 `TalentRecord` delete does **not** cascade into it — this
explicit DELETE is required. The ledger's immutability trigger blocks `UPDATE`,
not `DELETE`.

```sql
DELETE FROM consent."TalentConsentEvent"
WHERE tenant_id = :TENANT_ID AND talent_record_id = :TALENT_ID;
```

Forensic audit rows (`audit."ConsentAuditEvent".subject_id = :TALENT_ID`) are
retained under the audit-retention policy; delete them explicitly only when the
compliance order requires it.

> A programmatic erase hook (wiring this DELETE into the `DELETE
> /v1/talent-records/:id` path) is a deferred follow-up; today this is an
> operator SQL step.

## Step 6 — Verify

```sql
-- expect 0 rows for all four:
SELECT count(*) FROM talent_record."TalentRecord"       WHERE id = :TALENT_ID;
SELECT count(*) FROM talent_record."talent_resume_text" WHERE talent_record_id = :TALENT_ID;
SELECT count(*) FROM attachment."Attachment"
  WHERE owner_type='talent' AND owner_id = :TALENT_ID;
SELECT count(*) FROM consent."TalentConsentEvent"       WHERE talent_record_id = :TALENT_ID;
```

And re-run the Step-2 verify for each key (empty `Versions` + `DeleteMarkers`).

## Step 7 — The retained audit (record of process) + what remains out of scope

**Retained by design — the append-only record that erasure happened + why.**
These two audit streams are NOT deleted by this procedure (nor by the CLI). Their
PII scope is enumerated honestly so a reviewer knows exactly what persists:

- **`audit."ConsentAuditEvent"`** — the consent decision/process log, keyed by
  `subject_id = TALENT_ID`. After erasure it holds the historical
  grant/revoke/check rows (their `event_payload` JSONB carries scope + reason
  codes, and reconcile rows carry from/to record ids — no name/email/resume) PLUS
  the new `consent.erased` marker row (payload: the record + subject id sets and
  the tables cleared). **PII scope: identifiers (UUIDs) + consent decisions, no
  resume/name/contact content.** `is_anonymized` reads the marker and returns true.
- **`talent_trust."SubjectMergeOperation"`** — the merge/reversal audit, keyed by
  `surviving_/merged_subject_id` + `surviving_/superseded_record_id`. Its JSONB
  (`sweep_steps` / `ref_actions` / `collision_records`) may embed **row content
  captured at merge time** (potentially name/contact fields of a collided row).
  **PII scope: MAY contain contact-field content in `collision_records`** — if the
  order demands zero residual PII, delete the operation rows for these subjects
  explicitly; otherwise retain as the reversal/audit record.

Delete either stream explicitly **only** when the compliance order requires zero
residual identifiers — they are the forensic proof the erasure was performed.

**Deferred / out of scope:**

- **Record anonymization** (the ADR-0007 anonymization state machine) — the
  `is_anonymized` disposition is not yet built; not applied here.

---

## S2 write-guard triggers — break-glass recovery (unexpected write failures)

S2 (PR #949) attaches a `BEFORE INSERT OR UPDATE` guard trigger to every talent-keyed
table (`trg_s2_guard_talent_write`) plus one contact-keyed guard on
`sourced_talent."SourcedTalent"` (`trg_s2_guard_contact_write`). Each guarded write takes a
SHARED transaction advisory lock on the talent and is refused only if the talent id is
recorded in `consent."TalentErasureRun"` (an erased talent). Expected count on a database
where every talent-keyed table exists (PROD as of the S2 release): **45**.

Use this procedure ONLY when those triggers cause unexpected failures of normal writes
(e.g. talent create/update, pipeline, notes, documents returning 5xx with a trigger or
`s2_guard_*` error in the api/postgres logs). Proven end-to-end on a local HEAD stack
2026-10-17 (fault injected → writes failed → level A restored writes → restore re-armed
all guards and erasure protection).

> ⚠ **An image rollback does NOT remove these triggers** — they live in the database.
> Rolling back containers alone will not resolve a trigger fault.
>
> ⚠ **While the guards are disabled, Talent Erasure execution is PROHIBITED.** The guards
> are what serialize writers against an erasure; do not run `erase-talent --execute` or
> `--resume` until the restore below is complete and verified.

### 0. Capture (before changing anything)
```bash
sudo docker logs --since 15m aramo-prod-api 2>&1 | grep -iE "s2_guard|has been erased|trigger" | tail -20
sudo docker exec -i aramo-prod-postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tA' <<'SQL'
SELECT tgenabled, count(*) FROM pg_trigger
 WHERE tgname IN ('trg_s2_guard_talent_write','trg_s2_guard_contact_write') GROUP BY 1;
SQL
```
`O` = enabled. Record the count (expected 45 enabled).

### Level A — disable ONLY the S2 guard triggers (no schema or data change)
```bash
sudo docker exec -i aramo-prod-postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1' <<'SQL'
DO $$ DECLARE r RECORD; BEGIN
  FOR r IN SELECT n.nspname s, c.relname t, tg.tgname g FROM pg_trigger tg
           JOIN pg_class c ON c.oid = tg.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE tg.tgname IN ('trg_s2_guard_talent_write','trg_s2_guard_contact_write') LOOP
    EXECUTE format('ALTER TABLE %I.%I DISABLE TRIGGER %I', r.s, r.t, r.g);
  END LOOP; END $$;
SQL
```
Verify: the step-0 query now reports the guards as `D` (disabled) and **0** enabled. Re-run the
failing operation — normal writes must succeed. Nothing else in the schema is touched; no other
trigger (e.g. the IC-1 `user_tenant_no_repoint`, audit immutability) is affected.

### Restore — re-arm the guards (after the cause is understood/fixed)
Re-apply the S2 write-serialization migration. It is idempotent (`CREATE OR REPLACE FUNCTION`,
`DROP TRIGGER IF EXISTS` + `CREATE TRIGGER`), so it re-creates the guard functions and every
trigger ENABLED, on every talent-keyed table that exists:
```bash
cd /opt/aramo
sudo docker exec -i aramo-prod-postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 --single-transaction -q' \
  < libs/consent/prisma/migrations/20261016190000_s2_erasure_write_serialization/migration.sql
```
Verify: the step-0 query reports **45** enabled again; a normal write succeeds; and the erasure
guard is armed — if any erased talent exists, a write naming it is refused with
`talent <id> has been erased: <table> may not name it (S2)`.

If the fault is in the guard FUNCTION itself and is not yet fixed, stay on level A (guards
disabled, erasure execution prohibited) and escalate; do not re-apply until a corrected
migration is released.

### Level B (last resort) — database restore
Only if level A does not restore service: the release's pre-migration backup
(`/opt/aramo-backups/pre-<sha>-backup-*.sql`) is the restore point. A DB restore is a deliberate,
PO-authorized operation — surface it, do not auto-execute (see `RELEASE-box.md` ROLLBACK).

---

## Notes

- **Orphan sweep does NOT do this for you.** The S3 lifecycle `orphan-pending`
  rule only reaps objects whose upload was *never committed* to an attachment
  (≈24h). A committed resume is tagged `committed` and is retained until its
  retention-policy lifecycle rule or an explicit deletion like this one.
- This is a destructive, multi-system operation. Capture the Step-1 worklist and
  the Step-5 verification output as the erasure evidence.

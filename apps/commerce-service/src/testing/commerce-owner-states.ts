// TEST SUPPORT ONLY — COMMERCE-OWNER-1 (LOCKED bddec0fe) S7 / R-14, typed divergence DV-S7-2.
//
// The commerce owner's fixture writers for Pact provider states (and any gated real-Postgres spec). The
// entitlement, subscription and metering tables are commerce-service's (R-13). A product's provider-state handler
// never writes them directly: it calls one of these named writers, which the owner keeps next to its own code, so a
// change to a commerce table moves its fixtures with it. Each writer's SQL is the statement the provider state wrote
// before S7, unchanged. The fixture rows are written raw only where no owner path can produce them: a provider
// state's FAILED command, an expired approval, an operational alert, a held activation.
//
// `db` is any pg-shaped client (a `pg` Client or Pool) on the spec's own database.

export interface CommerceOwnerStatesDb {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- pg's QueryResult rows are untyped here
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

export interface LegalDocumentRef {
  key: string;
  version: string;
  sha256: string;
}

export interface FinanceRowSeed {
  id: string;
  tenant_id: string;
  plan_key: string;
  source: string;
  status?: string;
  ref?: string | null;
  commitment_end?: string;
  grace?: string;
  period_end?: string;
}

export function commerceOwnerStates(db: CommerceOwnerStatesDb) {
  async function inTransaction<T>(f: () => Promise<T>): Promise<T> {
    await db.query('BEGIN');
    try {
      const out = await f();
      await db.query('COMMIT');
      return out;
    } catch (e) {
      await db.query('ROLLBACK');
      throw e;
    }
  }

  return {
    // ── plan access (entitlement) ─────────────────────────────────────────────────────────────────

    /** Grants each capability to the tenant (PROVISIONING), keeping an existing grant. */
    async grantCapabilities(tenant_id: string, capabilities: readonly string[]): Promise<void> {
      for (const capability of capabilities) {
        await db.query(
          `INSERT INTO entitlement."TenantEntitlement" (tenant_id, capability, granted_source)
           VALUES ($1::uuid, $2::entitlement."Capability", 'PROVISIONING') ON CONFLICT DO NOTHING`,
          [tenant_id, capability],
        );
      }
    },

    /** Removes one capability from every tenant (a verifier's per-interaction reset). */
    async withdrawCapabilityEverywhere(capability: string): Promise<void> {
      await db.query(`DELETE FROM entitlement."TenantEntitlement" WHERE capability = $1::entitlement."Capability"`, [capability]);
    },

    /** Removes one capability from one tenant. */
    async withdrawCapability(tenant_id: string, capability: string): Promise<void> {
      await db.query(`DELETE FROM entitlement."TenantEntitlement" WHERE tenant_id = $1::uuid AND capability = $2::entitlement."Capability"`, [tenant_id, capability]);
    },

    // ── subscriptions ─────────────────────────────────────────────────────────────────────────────

    /** An open BASE Sign row on the plan's PUBLISHED version (kept when the tenant already has one). */
    async openSignBase(tenant_id: string, opts: { plan_key: string; source: 'DEVELOPMENT' | 'MANUAL'; created_by: string }): Promise<void> {
      await db.query(
        `INSERT INTO subscription."TenantSubscription" (id, tenant_id, plan_id, plan_version_id, product_key, composition_role, period_anchor, source, created_by)
         SELECT gen_random_uuid(), $1::uuid, p.id,
                (SELECT v.id FROM subscription."PlanVersion" v WHERE v.plan_id = p.id AND v.status = 'PUBLISHED'),
                p.product_key, 'BASE', now(), $3, $4
           FROM subscription."Plan" p WHERE p.key = $2 AND p.product_key = 'sign'
         ON CONFLICT (tenant_id, product_key) WHERE ended_at IS NULL AND composition_role = 'BASE' DO NOTHING`,
        [tenant_id, opts.plan_key, opts.source, opts.created_by],
      );
    },

    /** CCP-PERSONAL-ARRANGED-1 — the arrangement of the tenant's open BASE Sign row. */
    async setSignArrangement(tenant_id: string, arrangement: 'COMP' | 'AGREED' | null): Promise<void> {
      await db.query(
        `UPDATE subscription."TenantSubscription" SET arrangement = $2 WHERE tenant_id = $1::uuid AND product_key = 'sign' AND composition_role = 'BASE' AND ended_at IS NULL`,
        [tenant_id, arrangement],
      );
    },

    /** CCP-C2 — an open governed (MANUAL) BASE row on the included plan (a pre-existing subscription). */
    async governedManualRow(id: string, tenant_id: string, created_by: string): Promise<void> {
      await db.query(
        `INSERT INTO subscription."TenantSubscription" (id, tenant_id, plan_id, plan_version_id, product_key, composition_role, period_anchor, source, created_by)
         SELECT $1::uuid, $2::uuid, p.id, (SELECT v.id FROM subscription."PlanVersion" v WHERE v.plan_id = p.id AND v.status = 'PUBLISHED'), 'sign', 'BASE', now(), 'MANUAL', $3 FROM subscription."Plan" p WHERE p.key = 'aramo-sign-included-v1'`,
        [id, tenant_id, created_by],
      );
    },

    /** CCP-C4 — a Stripe-owned (SELF_SERVICE, provider-linked) Standard Business row. */
    async selfServiceStripeRow(id: string, tenant_id: string, account_ref: string, subscription_ref: string): Promise<void> {
      await db.query(
        `INSERT INTO subscription."TenantSubscription" (id, tenant_id, plan_id, plan_version_id, product_key, composition_role, period_anchor, source, created_by, billing_provider, billing_account_ref, billing_subscription_ref)
         SELECT $1::uuid, $2::uuid, p.id, (SELECT v.id FROM subscription."PlanVersion" v WHERE v.plan_id = p.id AND v.status = 'PUBLISHED'), p.product_key, 'BASE', now(), 'SELF_SERVICE', 'pact-c4', 'STRIPE', $3, $4
           FROM subscription."Plan" p WHERE p.key = 'aramo-sign-standard-business-v1'`,
        [id, tenant_id, account_ref, subscription_ref],
      );
    },

    /** CCP-A8 — a Stripe-owned Standard Business row, PAST_DUE, whose grace ended a day ago. */
    async pastDueStripeRow(id: string, tenant_id: string, account_ref: string, subscription_ref: string): Promise<void> {
      await db.query(
        `INSERT INTO subscription."TenantSubscription" (id, tenant_id, plan_id, plan_version_id, product_key, composition_role, period_anchor, source, created_by, status, grace_until, billing_provider, billing_account_ref, billing_subscription_ref)
         SELECT $1::uuid, $2::uuid, p.id, (SELECT v.id FROM subscription."PlanVersion" v WHERE v.plan_id = p.id AND v.status = 'PUBLISHED'), p.product_key, 'BASE', now() - interval '20 days', 'SELF_SERVICE', 'pact-a8', 'PAST_DUE', now() - interval '1 day', 'STRIPE', $3, $4
           FROM subscription."Plan" p WHERE p.key = 'aramo-sign-standard-business-v1'
         ON CONFLICT (id) DO NOTHING`,
        [id, tenant_id, account_ref, subscription_ref],
      );
    },

    /** CCP-PERSONAL-ARRANGED-1 — a PERSONAL tenant's system-opened FREE row. */
    async freePersonalRow(id: string, tenant_id: string): Promise<void> {
      await db.query(
        `INSERT INTO subscription."TenantSubscription" (id, tenant_id, plan_id, plan_version_id, product_key, composition_role, period_anchor, source, created_by)
         SELECT $1::uuid, $2::uuid, p.id, (SELECT v.id FROM subscription."PlanVersion" v WHERE v.plan_id = p.id AND v.status = 'PUBLISHED'), 'sign', 'BASE', now(), 'FREE', 'pact-arranged'
           FROM subscription."Plan" p WHERE p.key = 'aramo-sign-free-personal-v1'
         ON CONFLICT DO NOTHING`,
        [id, tenant_id],
      );
    },

    /** CCP-C3 — the fixed Stripe-owned PAST_DUE Standard Business row of the invoices state. */
    async invoicedStripeRow(tenant_id: string, account_ref: string, subscription_ref: string): Promise<void> {
      await db.query(
        `INSERT INTO subscription."TenantSubscription" (id, tenant_id, plan_id, plan_version_id, product_key, composition_role, period_anchor, source, created_by, status, billing_provider, billing_account_ref, billing_subscription_ref)
         SELECT 'cca10000-0000-7000-8000-0000000000d3'::uuid, $1::uuid, p.id, (SELECT v.id FROM subscription."PlanVersion" v WHERE v.plan_id = p.id AND v.status = 'PUBLISHED'), p.product_key, 'BASE', '2026-10-01T00:00:00Z', 'SELF_SERVICE', 'pact-c3', 'PAST_DUE', 'STRIPE', $2, $3
           FROM subscription."Plan" p WHERE p.key = 'aramo-sign-standard-business-v1'
         ON CONFLICT (id) DO NOTHING`,
        [tenant_id, account_ref, subscription_ref],
      );
    },

    /** CCP-C6 — a Finance fixture row (renewal, outstanding or held), as the lifecycle writes it. */
    async financeRow(s: FinanceRowSeed): Promise<void> {
      await db.query(
        `INSERT INTO subscription."TenantSubscription" (id, tenant_id, plan_id, plan_version_id, product_key, composition_role, period_anchor, source, created_by, status, billing_provider, billing_account_ref, billing_subscription_ref,
                                                      commitment_start, commitment_end, grace_until, current_period_end, provider_state_at)
         SELECT $1::uuid, $2::uuid, p.id, (SELECT v.id FROM subscription."PlanVersion" v WHERE v.plan_id = p.id AND v.status = 'PUBLISHED'), p.product_key, 'BASE', now() - interval '345 days', $3, 'pact-c6', $4,
                CASE WHEN $5::text IS NULL THEN NULL ELSE 'STRIPE' END, CASE WHEN $5::text IS NULL THEN NULL ELSE 'acct_pact_c6' END, $5::text,
                CASE WHEN $6::text IS NULL THEN NULL ELSE now() - interval '345 days' END, now() + ($6::text)::interval, now() + ($7::text)::interval, now() + ($8::text)::interval,
                CASE WHEN $5::text IS NULL THEN NULL ELSE now() END
           FROM subscription."Plan" p WHERE p.key = $9`,
        [s.id, s.tenant_id, s.source, s.status ?? 'ACTIVE', s.ref ?? null, s.commitment_end ?? null, s.grace ?? null, s.period_end ?? null, s.plan_key],
      );
    },

    /** CCP-B2 — a MANUAL BASE row pinned to a given plan version. */
    async pinnedVersionRow(id: string, tenant_id: string, plan_id: string, plan_version_id: string): Promise<void> {
      await db.query(
        `INSERT INTO subscription."TenantSubscription" (id, tenant_id, plan_id, plan_version_id, product_key, composition_role, period_anchor, source, created_by)
         VALUES ($1, $2, $3, $4, 'sign', 'BASE', now(), 'MANUAL', 'pact')`,
        [id, tenant_id, plan_id, plan_version_id],
      );
    },

    // ── legal ─────────────────────────────────────────────────────────────────────────────────────

    /** The person's IN_APP acceptance of a legal document version (kept when already recorded). */
    async acceptLegalInApp(a: { tenant_id: string; user_id: string; email: string; document: LegalDocumentRef }): Promise<void> {
      await db.query(
        `INSERT INTO subscription."LegalAcceptance" (id, tenant_id, user_id, subject_email, document_key, version, sha256, context, context_ref)
         SELECT gen_random_uuid(), $1::uuid, $2, $7, $3, $4, $5, 'IN_APP', $6
         WHERE NOT EXISTS (SELECT 1 FROM subscription."LegalAcceptance" WHERE tenant_id = $1::uuid AND user_id = $2 AND document_key = $3 AND version = $4)`,
        [a.tenant_id, a.user_id, a.document.key, a.document.version, a.document.sha256, `in_app:${a.tenant_id}:${a.user_id}`, a.email],
      );
    },

    // ── catalog ───────────────────────────────────────────────────────────────────────────────────

    /** Sign Business per-seat (A1-5) — the pact test price pinned to the PUBLISHED per-seat Standard Business version. */
    async pinPerSeatBusinessPrice(provider_price_ref: string, created_by: string): Promise<void> {
      await db.query(
        `INSERT INTO subscription."PlanVersionPrice" (id, plan_version_id, provider, provider_price_ref, created_by, created_at)
         SELECT gen_random_uuid(), v.id, 'STRIPE', $1, $2, now()
           FROM subscription."PlanVersion" v JOIN subscription."Plan" p ON p.id = v.plan_id
          WHERE p.key = 'aramo-sign-standard-business-v1' AND v.status = 'PUBLISHED' AND v.content->>'price_unit' = 'SEAT'`,
        [provider_price_ref, created_by],
      );
    },

    /** CCP-B2-backend — a test-only plan copied from the included plan's live rows. */
    async copyIncludedPlan(plan_id: string, key: string): Promise<void> {
      await db.query(
        `INSERT INTO subscription."Plan" (id, key, name, sellable, description, tenant_kind, sales_model, status, display_order, product_key)
         SELECT $1::uuid, $2, 'Pact B2', false, description, tenant_kind, sales_model, 'ACTIVE', 980, product_key FROM subscription."Plan" WHERE key = 'aramo-sign-included-v1'`,
        [plan_id, key],
      );
    },

    /** CCP-B2 — a fresh Sign plan with a monthly envelope allowance and a storage capacity. */
    async freshSignPlan(plan_id: string, key: string, name: string): Promise<void> {
      await db.query(
        `INSERT INTO subscription."Plan" (id, key, name, product_key, sales_model, status, sellable, list_price_minor, currency, billing_interval, display_order)
         VALUES ($1, $2, $3, 'sign', 'SELF_SERVICE', 'ACTIVE', false, 1900, 'USD', 'MONTH', 500)`,
        [plan_id, key, name],
      );
      await db.query(`INSERT INTO subscription."PlanAllowance" (plan_id, allowance_key, included_quantity, unlimited, period) VALUES ($1, 'sign.envelopes', 100, false, 'MONTHLY')`, [plan_id]);
      await db.query(`INSERT INTO subscription."PlanCapacity" (plan_id, capacity_key, limit_quantity, unlimited) VALUES ($1, 'sign.storage_bytes', 5368709120, false)`, [plan_id]);
    },

    /** A DRAFT version of the plan carrying its live content (the A5 guard publishes only from DRAFT). */
    async draftVersionFromLive(plan_id: string, version_number: number): Promise<{ id: string; content_checksum: string }> {
      const v = await db.query(
        `INSERT INTO subscription."PlanVersion" (id, plan_id, version_number, status, content, content_checksum, created_by, created_at)
         SELECT gen_random_uuid(), $1::uuid, $2, 'DRAFT', x.c, subscription.ccp_plan_version_checksum(x.c), 'pact', now()
           FROM (SELECT subscription.ccp_plan_live_content($1::uuid) AS c) x
         RETURNING id, content_checksum`,
        [plan_id, version_number],
      );
      return v.rows[0] as { id: string; content_checksum: string };
    },

    async publishVersion(version_id: string): Promise<void> {
      await db.query(`UPDATE subscription."PlanVersion" SET status = 'PUBLISHED', published_at = now() WHERE id = $1`, [version_id]);
    },

    /** CCP Billing Products — a provider sync that did not succeed (NEEDS_ATTENTION). */
    async billingProductSyncNeedingAttention(s: { id: string; change_request_id: string; plan_id: string; plan_version_id: string }): Promise<void> {
      await db.query(
        `INSERT INTO subscription."BillingProductSync" (id, change_request_id, plan_id, plan_version_id, provider, interval, product_id, status, attempts, next_attempt_at, last_error, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'APP_STORE', 'MONTH', 'ai.aramo.sign.pact.monthly', 'NEEDS_ATTENTION', 1, now(), 'no exact price point', now(), now())`,
        [s.id, s.change_request_id, s.plan_id, s.plan_version_id],
      );
    },

    // ── governance ────────────────────────────────────────────────────────────────────────────────

    /** CCP-FIX1 — an APPROVED request moved to APPLY_EXPIRED raw (triggers off for that one statement). Returns the rows moved. */
    async expireApprovedRequest(id: string): Promise<number> {
      await db.query('BEGIN');
      await db.query(`SET LOCAL session_replication_role = replica`);
      const r = await db.query(`UPDATE subscription."CommercialChangeRequest" SET state = 'APPLY_EXPIRED', updated_at = now() WHERE id = $1 AND state = 'APPROVED'`, [id]);
      await db.query('COMMIT');
      return r.rowCount ?? 0;
    },

    /** CCP-DG — the policy version made ACTIVE raw (the previously ACTIVE one RETIRED), in one transaction. */
    async activatePolicyVersionRaw(id: string): Promise<void> {
      await inTransaction(async () => {
        await db.query(`UPDATE subscription."CommercialPolicyVersion" SET status = 'RETIRED', retired_at = now() WHERE status = 'ACTIVE' AND id <> $1`, [id]);
        await db.query(`UPDATE subscription."CommercialPolicyVersion" SET status = 'ACTIVE', activated_at = now() WHERE id = $1 AND status <> 'ACTIVE'`, [id]);
      });
    },

    async draftPolicyVersion(v: { id: string; version_number: number; content: Record<string, unknown>; content_checksum: string; note: string }): Promise<void> {
      await db.query(`INSERT INTO subscription."CommercialPolicyVersion" (id, version_number, status, content, content_checksum, note) VALUES ($1, $2, 'DRAFT', $3::jsonb, $4, $5)`, [
        v.id,
        v.version_number,
        JSON.stringify(v.content),
        v.content_checksum,
        v.note,
      ]);
    },

    /** CCP-B5 — a DRAFT policy version retired (activated then retired, the previous ACTIVE restored), in one transaction. */
    async retireDraftPolicyVersion(id: string): Promise<void> {
      await db.query('BEGIN');
      const prev = (await db.query(`UPDATE subscription."CommercialPolicyVersion" SET status = 'RETIRED', retired_at = now() WHERE status = 'ACTIVE' RETURNING id`)).rows[0] as { id: string };
      await db.query(`UPDATE subscription."CommercialPolicyVersion" SET status = 'ACTIVE', activated_at = now() WHERE id = $1`, [id]);
      await db.query(`UPDATE subscription."CommercialPolicyVersion" SET status = 'RETIRED', retired_at = now() WHERE id = $1`, [id]);
      await db.query(`UPDATE subscription."CommercialPolicyVersion" SET status = 'ACTIVE', activated_at = now(), retired_at = NULL WHERE id = $1`, [prev.id]);
      await db.query('COMMIT');
    },

    // ── billing operations ────────────────────────────────────────────────────────────────────────

    /** CCP-C1 — a SUBSCRIPTION_CANCEL command driven through its own state machine to FAILED. */
    async failedBillingCommand(c: { id: string; change_request_id: string; tenant_id: string; created_by: string }): Promise<void> {
      await db.query(
        `INSERT INTO subscription."BillingProviderCommand" (id, provider, command_kind, change_request_id, step, idempotency_key, tenant_id, product_key, target_ref, params, state, attempts, created_by, created_at, updated_at)
         VALUES ($1, 'STRIPE', 'SUBSCRIPTION_CANCEL', $2::uuid, 'end_self_service', 'aramo-ccp-' || $2::text || '-end_self_service', $3, 'sign', 'sub_pact_c1', '{"mode":"IMMEDIATE"}', 'PENDING', 0, $4, now(), now())`,
        [c.id, c.change_request_id, c.tenant_id, c.created_by],
      );
      await db.query(`UPDATE subscription."BillingProviderCommand" SET state = 'DISPATCHING', attempts = 1, lease_until = now() + interval '5 minutes', updated_at = now() WHERE id = $1`, [c.id]);
      await db.query(
        `UPDATE subscription."BillingProviderCommand" SET state = 'FAILED', failed_at = now(), lease_until = NULL, last_error_code = 'PROVIDER_REFUSED', last_error_detail = 'billing provider unavailable: No such subscription', updated_at = now() WHERE id = $1`,
        [c.id],
      );
    },

    /** CCP-C1 — a webhook inbox event driven RECEIVED → PROCESSING → FAILED. */
    async failedWebhookEvent(id: string, provider_event_id: string): Promise<void> {
      await db.query(
        `INSERT INTO subscription."BillingWebhookInbox" (id, provider, provider_event_id, event_type, event_created_at, subscription_ref, product_key, status, attempts, received_at, updated_at)
         VALUES ($1, 'STRIPE', $2, 'invoice.paid', now(), 'sub_pact_c1', 'sign', 'RECEIVED', 0, now(), now())`,
        [id, provider_event_id],
      );
      await db.query(`UPDATE subscription."BillingWebhookInbox" SET status = 'PROCESSING', attempts = 1, lease_until = now() + interval '5 minutes', updated_at = now() WHERE id = $1`, [id]);
      await db.query(
        `UPDATE subscription."BillingWebhookInbox" SET status = 'FAILED', lease_until = NULL, last_error = 'billing provider unavailable: down', next_attempt_at = now() + interval '1 minute', updated_at = now() WHERE id = $1`,
        [id],
      );
    },

    /** A CREATED checkout intent on the Standard Business plan (a held activation's intent). */
    async checkoutIntent(i: { id: string; tenant_id: string; user_id: string; session_ref: string; ignoreExisting?: boolean }): Promise<void> {
      await db.query(
        `INSERT INTO subscription."CheckoutIntent" (id, tenant_id, user_id, plan_id, provider, provider_session_ref)
         SELECT $1::uuid, $2::uuid, $3, p.id, 'STRIPE', $4 FROM subscription."Plan" p WHERE p.key = 'aramo-sign-standard-business-v1'${i.ignoreExisting === true ? '\n         ON CONFLICT (id) DO NOTHING' : ''}`,
        [i.id, i.tenant_id, i.user_id, i.session_ref],
      );
    },

    /** An open reconciliation flag (the Conv. C-7 hold: governed_subscription_open). */
    async reconciliationFlag(f: {
      id: string;
      tenant_id: string;
      subscription_ref: string;
      reason: string;
      intent_id?: string;
      account_country?: string;
      ignoreOpen?: boolean;
    }): Promise<void> {
      await db.query(
        `INSERT INTO subscription."BillingReconciliationFlag" (id, tenant_id, provider, subscription_ref, intent_id, reason, account_country)
         VALUES ($1::uuid, $2::uuid, 'STRIPE', $3, $4::uuid, $5, $6)${f.ignoreOpen === true ? '\n         ON CONFLICT ("provider", "subscription_ref", "reason") WHERE "resolved_at" IS NULL DO NOTHING' : ''}`,
        [f.id, f.tenant_id, f.subscription_ref, f.intent_id ?? null, f.reason, f.account_country ?? null],
      );
    },

    /** CCP-D3 — an OPEN operational alert (the register's INSERT rule: OPEN, one detection). */
    async openAlert(kind: 'billing_command_failed' | 'approval_apply_failed', a: { id: string; subject_id: string; tenant_id: string }): Promise<void> {
      if (kind === 'billing_command_failed') {
        await db.query(
          `INSERT INTO subscription."CommercialOperationalAlert" (id, alert_type, family, subject_kind, subject_id, tenant_id, product_key, status, detail, evidence, detection_count, first_detected_at, last_detected_at, updated_at)
           VALUES ($1, 'COMMAND_FAILED', 'BILLING', 'billing_command', $2, $3, 'sign', 'OPEN', 'SUBSCRIPTION_CANCEL FAILED PROVIDER_REFUSED after 1 attempt(s)', '{"state":"FAILED","failure_code":"PROVIDER_REFUSED"}', 1, now(), now(), now())`,
          [a.id, a.subject_id, a.tenant_id],
        );
        return;
      }
      await db.query(
        `INSERT INTO subscription."CommercialOperationalAlert" (id, alert_type, family, subject_kind, subject_id, tenant_id, product_key, status, detail, evidence, detection_count, first_detected_at, last_detected_at, updated_at)
         VALUES ($1, 'APPLY_FAILED', 'APPROVAL', 'change_request', $2, $3, 'sign', 'OPEN', 'SUBSCRIPTION_OPEN apply failed after 1 attempt(s); retryable', '{"state":"APPLY_FAILED","apply_attempts":1}', 1, now(), now(), now())`,
        [a.id, a.subject_id, a.tenant_id],
      );
    },

    /** CCP-D1 — the derived October roll-up skewed from the ledger by one reservation (does not reconcile). */
    async skewUsageRollup(tenant_id: string): Promise<void> {
      await db.query(`UPDATE subscription."UsageRollupPeriod" SET reserved_count = reserved_count + 1 WHERE tenant_id = $1::uuid AND period_start = '2026-10-01T00:00:00Z'`, [tenant_id]);
    },
  };
}

export type CommerceOwnerStates = ReturnType<typeof commerceOwnerStates>;

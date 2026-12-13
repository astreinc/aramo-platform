import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const { like, uuid, regex, integer, eachLike } = MatchersV3;

// SKILL-TAX-1F-B2 — platform skill-governance consumer Pact.
//
// Consumer:  platform-governance-consumer  (the apps/platform-web skills-taxonomy
//                                            admin + AI-proposal ratification console)
// Provider:  aramo-core                    (apps/ats-service, the /platform/* surface)
//
// Scope: the platform-tier canonical-taxonomy governance contract SHAPE — a create
// mutation, the counts-only review queue, the atomic proposal accept, and the DDR
// §13.1 tier tripwire (a tenant-tier token is refused 403). ATI-SEP-1 A2 A-c (P1)
// adds the platform-owned MatchingPolicy (read, create a version, activate, tripwire). Every governed operation
// carries consumer_type=platform; the taxonomy is platform-global (no tenant scope,
// no PII); the review queue is COUNTS-ONLY (never a tenant id in a response).

const provider = new PactV4({
  consumer: 'platform-governance-consumer',
  provider: 'aramo-core',
  dir: resolve(__dirname, '../../../pacts'),
  logLevel: 'warn',
});

const SKILL_ID = '01900000-0000-7000-8000-0000000ab001';
const PROPOSAL_ID = '01900000-0000-7000-8000-0000000ab002';
const ALIAS_ID = '01900000-0000-7000-8000-0000000ab003';
const REQUEST_ID = '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1bb0';
const PLATFORM_BEARER = 'Bearer eyJfake.platform.token';
const RECRUITER_BEARER = 'Bearer eyJfake.token';
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
// ATI-SEP-1 A2 A-c (P1) — MatchingPolicy fixtures (v1 = the migration seed id).
const POLICY_V1_ID = '019a0000-0000-7000-8000-00000000a001';
const POLICY_V2_ID = '01900000-0000-7000-8000-0000000ab0a2';
const POLICY_THRESHOLDS = {
  backend_engineer: { count: 2, requires_ingested: true },
  frontend_engineer: { count: 2, requires_ingested: true },
  fullstack_engineer: { count: 2, requires_ingested: true },
  devops_sre: { count: 2, requires_ingested: true },
  data_engineer: { count: 2, requires_ingested: true },
  architect: { count: 3, requires_ingested: true },
  qa_test_engineer: { count: 2, requires_ingested: true },
  product_project_manager: { count: 2, requires_ingested: false },
  business_analyst: { count: 2, requires_ingested: false },
};

describe('platform-governance-consumer → /platform/* skill governance', () => {
  it('POST /platform/skills → 201 SkillView (create a canonical skill)', async () => {
    const body = { canonical_name: 'Kubernetes', description: 'Container orchestration' };
    await provider
      .addInteraction()
      .given('a platform operator may govern the canonical skills taxonomy')
      .uponReceiving('a create-canonical-skill request')
      .withRequest('POST', '/platform/skills', (b) => {
        b.headers({ Authorization: like(PLATFORM_BEARER), 'Content-Type': 'application/json' }).jsonBody(body);
      })
      .willRespondWith(201, (b) => {
        b.headers({ 'X-Request-ID': uuid(REQUEST_ID) }).jsonBody({
          id: uuid(SKILL_ID),
          canonical_name: like('Kubernetes'),
          normalized_name: like('kubernetes'),
          description: like('Container orchestration'),
          status: like('active'),
          merged_into_skill_id: null,
          created_at: regex(ISO_TIMESTAMP, '2026-09-18T00:00:01Z'),
          updated_at: regex(ISO_TIMESTAMP, '2026-09-18T00:00:01Z'),
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/platform/skills`, {
          method: 'POST',
          headers: { Authorization: PLATFORM_BEARER, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(201);
        const json = (await res.json()) as { status: string; merged_into_skill_id: string | null };
        expect(json.status).toBe('active');
        expect(json.merged_into_skill_id).toBeNull();
      });
  });

  it('GET /platform/skill-review-queue → 200 counts-only page', async () => {
    await provider
      .addInteraction()
      .given('the skill review queue has an unresolved surface with cross-domain occurrences')
      .uponReceiving('a review-queue read')
      .withRequest('GET', '/platform/skill-review-queue', (b) => {
        b.query({ limit: '50' }).headers({ Authorization: like(PLATFORM_BEARER) });
      })
      .willRespondWith(200, (b) => {
        b.headers({ 'X-Request-ID': uuid(REQUEST_ID) }).jsonBody({
          rows: eachLike({
            surface_form: like('kubernetes'),
            occurrence_count: integer(3),
            tenant_count: integer(2),
          }),
          next_cursor: null,
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/platform/skill-review-queue?limit=50`, {
          headers: { Authorization: PLATFORM_BEARER },
        });
        expect(res.status).toBe(200);
        const json = (await res.json()) as {
          rows: Array<Record<string, unknown>>;
          next_cursor: string | null;
        };
        expect(Array.isArray(json.rows)).toBe(true);
        // Counts-only contract: NO tenant id field may appear on a row.
        for (const row of json.rows) {
          expect(row).not.toHaveProperty('tenant_id');
          expect(row).not.toHaveProperty('tenant_ids');
          expect(typeof row['tenant_count']).toBe('number');
        }
      });
  });

  it('POST /platform/skill-proposals/{id}/accept → 200 ProposalView ACCEPTED', async () => {
    await provider
      .addInteraction()
      .given('a PENDING alias proposal exists for a canonical skill')
      .uponReceiving('an accept-proposal decision')
      .withRequest('POST', `/platform/skill-proposals/${PROPOSAL_ID}/accept`, (b) => {
        b.headers({ Authorization: like(PLATFORM_BEARER) });
      })
      .willRespondWith(200, (b) => {
        b.headers({ 'X-Request-ID': uuid(REQUEST_ID) }).jsonBody({
          id: uuid(PROPOSAL_ID),
          proposal_type: like('ALIAS'),
          source: like('AI_RECOMMENDED'),
          status: like('ACCEPTED'),
          payload: like({ skill_id: SKILL_ID, alias: 'K8s', alias_type: 'ABBREVIATION' }),
          proposed_by: null,
          proposed_at: regex(ISO_TIMESTAMP, '2026-09-18T00:00:01Z'),
          decided_by: uuid('01900000-0000-7000-8000-0000000ac001'),
          decided_at: regex(ISO_TIMESTAMP, '2026-09-18T00:00:02Z'),
          decision_reason: null,
          applied_entity_id: uuid(ALIAS_ID),
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/platform/skill-proposals/${PROPOSAL_ID}/accept`, {
          method: 'POST',
          headers: { Authorization: PLATFORM_BEARER },
        });
        expect(res.status).toBe(200);
        const json = (await res.json()) as { status: string; applied_entity_id: string | null };
        expect(json.status).toBe('ACCEPTED');
        expect(json.applied_entity_id).not.toBeNull();
      });
  });

  it('GET /platform/skills with a tenant-tier token → 403 (DDR §13.1 tripwire)', async () => {
    await provider
      .addInteraction()
      .given('a platform operator may govern the canonical skills taxonomy')
      .uponReceiving('a tenant-tier token hitting a platform route')
      .withRequest('GET', '/platform/skills', (b) => {
        b.headers({ Authorization: like(RECRUITER_BEARER) });
      })
      .willRespondWith(403, (b) => {
        b.jsonBody({
          error: {
            code: like('INSUFFICIENT_PERMISSIONS'),
            message: like('Platform routes require consumer_type=platform'),
          },
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/platform/skills`, {
          headers: { Authorization: RECRUITER_BEARER },
        });
        expect(res.status).toBe(403);
        const json = (await res.json()) as { error: { code: string } };
        expect(json.error.code).toBe('INSUFFICIENT_PERMISSIONS');
      });
  });

  // SKILL-TAX-1F-B3 — governance detail reads (skill + aliases + versions + relationships).
  it('GET /platform/skills/{id} → 200 SkillView (detail overview)', async () => {
    await provider
      .addInteraction()
      .given('a canonical skill with an alias, a version, and a relationship exists')
      .uponReceiving('a read-one-skill request')
      .withRequest('GET', `/platform/skills/${SKILL_ID}`, (b) => {
        b.headers({ Authorization: like(PLATFORM_BEARER) });
      })
      .willRespondWith(200, (b) => {
        b.headers({ 'X-Request-ID': uuid(REQUEST_ID) }).jsonBody({
          id: uuid(SKILL_ID),
          canonical_name: like('Kubernetes'),
          normalized_name: like('kubernetes'),
          description: null,
          status: like('active'),
          merged_into_skill_id: null,
          created_at: regex(ISO_TIMESTAMP, '2026-09-18T00:00:01Z'),
          updated_at: regex(ISO_TIMESTAMP, '2026-09-18T00:00:01Z'),
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/platform/skills/${SKILL_ID}`, {
          headers: { Authorization: PLATFORM_BEARER },
        });
        expect(res.status).toBe(200);
        const json = (await res.json()) as { id: string };
        expect(json.id).toBe(SKILL_ID);
      });
  });

  it('GET /platform/skills/{id} → 404 for an unknown skill', async () => {
    const missing = '01900000-0000-7000-8000-0000000abfff';
    await provider
      .addInteraction()
      .given('a platform operator may govern the canonical skills taxonomy')
      .uponReceiving('a read-one-skill request for an unknown id')
      .withRequest('GET', `/platform/skills/${missing}`, (b) => {
        b.headers({ Authorization: like(PLATFORM_BEARER) });
      })
      .willRespondWith(404, (b) => {
        b.jsonBody({ error: { code: like('NOT_FOUND'), message: like('Skill not found') } });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/platform/skills/${missing}`, {
          headers: { Authorization: PLATFORM_BEARER },
        });
        expect(res.status).toBe(404);
        const json = (await res.json()) as { error: { code: string } };
        expect(json.error.code).toBe('NOT_FOUND');
      });
  });

  it('GET /platform/skills/{id}/aliases → 200 { aliases: [...] }', async () => {
    await provider
      .addInteraction()
      .given('a canonical skill with an alias, a version, and a relationship exists')
      .uponReceiving('a list-skill-aliases request')
      .withRequest('GET', `/platform/skills/${SKILL_ID}/aliases`, (b) => {
        b.headers({ Authorization: like(PLATFORM_BEARER) });
      })
      .willRespondWith(200, (b) => {
        b.headers({ 'X-Request-ID': uuid(REQUEST_ID) }).jsonBody({
          aliases: eachLike({
            id: uuid(ALIAS_ID),
            skill_id: uuid(SKILL_ID),
            alias: like('K8s'),
            normalized_alias: like('k8s'),
            alias_type: like('ABBREVIATION'),
            status: like('active'),
          }),
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/platform/skills/${SKILL_ID}/aliases`, {
          headers: { Authorization: PLATFORM_BEARER },
        });
        expect(res.status).toBe(200);
        const json = (await res.json()) as { aliases: Array<{ skill_id: string }> };
        expect(Array.isArray(json.aliases)).toBe(true);
        expect(json.aliases[0]!.skill_id).toBe(SKILL_ID);
      });
  });

  it('GET /platform/skills/{id}/versions → 200 { versions: [...] }', async () => {
    await provider
      .addInteraction()
      .given('a canonical skill with an alias, a version, and a relationship exists')
      .uponReceiving('a list-skill-versions request')
      .withRequest('GET', `/platform/skills/${SKILL_ID}/versions`, (b) => {
        b.headers({ Authorization: like(PLATFORM_BEARER) });
      })
      .willRespondWith(200, (b) => {
        b.headers({ 'X-Request-ID': uuid(REQUEST_ID) }).jsonBody({
          versions: eachLike({
            id: uuid('01900000-0000-7000-8000-0000000ac010'),
            skill_id: uuid(SKILL_ID),
            version: like('1.29'),
            normalized_version: like('1.29'),
            version_family: null,
            status: like('active'),
          }),
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/platform/skills/${SKILL_ID}/versions`, {
          headers: { Authorization: PLATFORM_BEARER },
        });
        expect(res.status).toBe(200);
        const json = (await res.json()) as { versions: Array<{ skill_id: string }> };
        expect(json.versions[0]!.skill_id).toBe(SKILL_ID);
      });
  });

  it('GET /platform/skills/{id}/relationships → 200 { relationships: [...] }', async () => {
    await provider
      .addInteraction()
      .given('a canonical skill with an alias, a version, and a relationship exists')
      .uponReceiving('a list-skill-relationships request')
      .withRequest('GET', `/platform/skills/${SKILL_ID}/relationships`, (b) => {
        b.headers({ Authorization: like(PLATFORM_BEARER) });
      })
      .willRespondWith(200, (b) => {
        b.headers({ 'X-Request-ID': uuid(REQUEST_ID) }).jsonBody({
          relationships: eachLike({
            id: uuid('01900000-0000-7000-8000-0000000ac020'),
            source_skill_id: uuid(SKILL_ID),
            target_skill_id: uuid('01900000-0000-7000-8000-0000000ac021'),
            relationship_type: like('BUILT_ON'),
            directionality: like('DIRECTED'),
            status: like('active'),
            source: like('ADMIN_CURATED'),
            source_ref: null,
          }),
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/platform/skills/${SKILL_ID}/relationships`, {
          headers: { Authorization: PLATFORM_BEARER },
        });
        expect(res.status).toBe(200);
        const json = (await res.json()) as { relationships: Array<{ source_skill_id: string }> };
        expect(json.relationships[0]!.source_skill_id).toBe(SKILL_ID);
      });
  });

  // ===== ATI-SEP-1 A2 A-c (P1) — the platform-owned MatchingPolicy =====
  // Versioned + append-only, one ACTIVE version; version 1 is the seeded compiled
  // defaults. platform:matching_policy:read / :write; platform tier only.
  it('GET /platform/matching-policy → 200 active version + history', async () => {
    await provider
      .addInteraction()
      .given('the platform matching policy holds the seeded version 1')
      .uponReceiving('a read-matching-policy request')
      .withRequest('GET', '/platform/matching-policy', (b) => {
        b.headers({ Authorization: like(PLATFORM_BEARER) });
      })
      .willRespondWith(200, (b) => {
        b.headers({ 'X-Request-ID': uuid(REQUEST_ID) }).jsonBody({
          active: {
            id: uuid(POLICY_V1_ID),
            version_number: integer(1),
            status: like('ACTIVE'),
            evidence_thresholds: like(POLICY_THRESHOLDS),
            note: like('Seed'),
            created_by: null,
            created_at: regex(ISO_TIMESTAMP, '2026-10-23T00:00:01Z'),
            activated_by: null,
            activated_at: regex(ISO_TIMESTAMP, '2026-10-23T00:00:01Z'),
            retired_at: null,
          },
          versions: eachLike({
            id: uuid(POLICY_V1_ID),
            version_number: integer(1),
            status: like('ACTIVE'),
            evidence_thresholds: like(POLICY_THRESHOLDS),
            note: like('Seed'),
            created_by: null,
            created_at: regex(ISO_TIMESTAMP, '2026-10-23T00:00:01Z'),
            activated_by: null,
            activated_at: regex(ISO_TIMESTAMP, '2026-10-23T00:00:01Z'),
            retired_at: null,
          }),
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/platform/matching-policy`, {
          headers: { Authorization: PLATFORM_BEARER },
        });
        expect(res.status).toBe(200);
        const json = (await res.json()) as { active: { status: string } | null; versions: unknown[] };
        expect(json.active?.status).toBe('ACTIVE');
        expect(json.versions.length).toBeGreaterThan(0);
      });
  });

  it('POST /platform/matching-policy/versions → 201 DRAFT version', async () => {
    const body = { evidence_thresholds: { ...POLICY_THRESHOLDS, architect: { count: 4, requires_ingested: true } }, note: 'raise architect' };
    await provider
      .addInteraction()
      .given('the platform matching policy holds the seeded version 1')
      .uponReceiving('a create-matching-policy-version request')
      .withRequest('POST', '/platform/matching-policy/versions', (b) => {
        b.headers({ Authorization: like(PLATFORM_BEARER), 'Content-Type': 'application/json' }).jsonBody(body);
      })
      .willRespondWith(201, (b) => {
        b.headers({ 'X-Request-ID': uuid(REQUEST_ID) }).jsonBody({
          id: uuid(POLICY_V2_ID),
          version_number: integer(2),
          status: like('DRAFT'),
          evidence_thresholds: like(body.evidence_thresholds),
          note: like('raise architect'),
          created_by: uuid('01900000-0000-7000-8000-0000000ac001'),
          created_at: regex(ISO_TIMESTAMP, '2026-10-23T00:00:02Z'),
          activated_by: null,
          activated_at: null,
          retired_at: null,
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/platform/matching-policy/versions`, {
          method: 'POST',
          headers: { Authorization: PLATFORM_BEARER, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(201);
        const json = (await res.json()) as { status: string; activated_at: string | null };
        expect(json.status).toBe('DRAFT');
        expect(json.activated_at).toBeNull();
      });
  });

  it('POST /platform/matching-policy/versions/{id}/activate → 200 ACTIVE version', async () => {
    await provider
      .addInteraction()
      .given('a DRAFT matching policy version 2 exists')
      .uponReceiving('an activate-matching-policy-version request')
      .withRequest('POST', `/platform/matching-policy/versions/${POLICY_V2_ID}/activate`, (b) => {
        b.headers({ Authorization: like(PLATFORM_BEARER) });
      })
      .willRespondWith(200, (b) => {
        b.headers({ 'X-Request-ID': uuid(REQUEST_ID) }).jsonBody({
          id: uuid(POLICY_V2_ID),
          version_number: integer(2),
          status: like('ACTIVE'),
          evidence_thresholds: like(POLICY_THRESHOLDS),
          note: like('raise architect'),
          created_by: uuid('01900000-0000-7000-8000-0000000ac001'),
          created_at: regex(ISO_TIMESTAMP, '2026-10-23T00:00:02Z'),
          activated_by: uuid('01900000-0000-7000-8000-0000000ac001'),
          activated_at: regex(ISO_TIMESTAMP, '2026-10-23T00:00:03Z'),
          retired_at: null,
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/platform/matching-policy/versions/${POLICY_V2_ID}/activate`, {
          method: 'POST',
          headers: { Authorization: PLATFORM_BEARER },
        });
        expect(res.status).toBe(200);
        const json = (await res.json()) as { status: string };
        expect(json.status).toBe('ACTIVE');
      });
  });

  it('GET /platform/matching-policy with a tenant-tier token → 403 (tenants cannot read or edit)', async () => {
    await provider
      .addInteraction()
      .given('the platform matching policy holds the seeded version 1')
      .uponReceiving('a tenant-tier token hitting the matching policy route')
      .withRequest('GET', '/platform/matching-policy', (b) => {
        b.headers({ Authorization: like(RECRUITER_BEARER) });
      })
      .willRespondWith(403, (b) => {
        b.jsonBody({
          error: {
            code: like('INSUFFICIENT_PERMISSIONS'),
            message: like('Platform routes require consumer_type=platform'),
          },
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/platform/matching-policy`, {
          headers: { Authorization: RECRUITER_BEARER },
        });
        expect(res.status).toBe(403);
      });
  });
});

beforeAll(() => undefined);
afterAll(() => undefined);

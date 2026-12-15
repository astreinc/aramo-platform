import { describe, expect, it } from 'vitest';
import { SEED_SCOPE_KEYS } from '@aramo/identity-contracts';

// Company-Fields v1.1 â scope-catalog parity (unit tier). The authoritative
// GRANT-TABLE proof (which roles hold company:read_commercial) is the
// real-DB resolve in identity.integration.spec.ts ("Company-Fields v1.1 â
// grant-table"); this unit spec pins the catalog entry exists exactly once.
describe('Company-Fields v1.1 â company:read_commercial catalog parity', () => {
  it('SEED_SCOPE_KEYS contains company:read_commercial exactly once', () => {
    expect(SEED_SCOPE_KEYS).toContain('company:read_commercial');
    expect(
      SEED_SCOPE_KEYS.filter((k) => k === 'company:read_commercial'),
    ).toHaveLength(1);
  });

  it('SEED_SCOPE_KEYS is 132 (107 + 4 Track4/T4-D assignment + 1 Slice#3 assignment:extend + 2 Track5/T5-P1 assignment:commercials + 2 Track8/T8-P2 requisition:import + 2 Track7/T7-P1 placement:permanent + 1 Track7/T7-P2 placement:remedy:resolve + 1 Track7/T7-P3 placement:permanent:terms:write + 2 Track8/T8-CONNECTOR-A integration + 1 L1-A requisition:create:establish + 4 COMM-B2 communication)', () => {
    expect(SEED_SCOPE_KEYS).toHaveLength(208); // Phase 3 R-1 +1 scope / +2 grants → 25 / 208 / 991 (tenant:admin:integrations, 0x337 × tenant_owner/tenant_admin, md5 org-ms-1 ids) → 207+1=208. // CCP-A1-A2 +1 scope / +2 grants → 25 / 207 / 989 (platform:payment:request, 0x336) → 206+1=207. // CCP-A1-A1 +1 scope / +3 grants → 25 / 206 / 987 (platform:billing:amount:read, 0x335) → 205+1=206. // CCP A1 +6 roles / +15 scopes / +45 grants → 25 / 205 / 984 (15 platform:* commercial scopes) → 190+15=205. // ATI-SEP-1 A2 A-c (P1) +2 platform:matching_policy:{read,write} (super_admin only) → 188+2=190. // ORG-UX-1 +1 document_template:author (scope-node 0x1d9) → 187+1=188. // Remediation v1.0 R3 +1 pipeline:re-add (scope-node 0x1414) → 186+1=187. // DOC-TEMPLATE-LIB-1 T-5 −2 sign:template:{use,manage} → 188−2=186. // DOC-TEMPLATE-LIB-1 T-2 +2 platform:document_template:{read,manage} (super_admin only) → 186+2=188. // Sign S-1 +10 Sign permission-contract scopes → 176+10=186. // TIP-E2E INC-3 A1 +1 screening:transcript:read → 175+1=176. // TIP-E2E INC-3 +4 screening:{read,create,edit,confirm} (scope-nodes 0x1405..0x1408) → 171+4=175. // TIP-E2E INC-1a +1 examination:create (recruiter-gated examine mint, scope-node 0x1404) → 170+1=171. // M365-SCHED-1 A1 +3 communication:meeting:{read,edit,cancel} → 167+3=170. // CRM-1 (SavedList activation) +4 saved-list:{read,create,edit,delete} → 163+4=167. // R-SYNC union: D-EMAIL-TPL-1 (ET-4) +2 communication:template:{read,manage} + PX-V1 PX-3 +3 sign:envelope:{create,send,read} → 158+3+2=163. // CSP PR-2 +3 client-submittal-policy:{read,write,override} → 155+3=158. DOC-3 +1 document:execute → 154+1=155. DOC-2 +4 (document_template:{read,manage}, document_requirement:{read,manage}) → 150+4=154. DOC-1a +3 document scopes → 147+3=150. // TI-1D-D +1 pipeline:resume:set (dedicated Requisition-context resume-select mutation scope) -> 146+1=147. SKILL-TAX-1F-A +2 platform:skill:{read,manage} → 144+2=146. talent:edit:contact +1 (owner/admin contact-anchor edit) → 143+1=144. WL-B2 +1 address:lookup (dedicated address-lookup scope) -> 143. COMM PART A +1 engagement:policy:override -> 142. COMM-C2B +2 communication:email:send + communication:meeting:create → 141. COMM-C3 +2 engagement:policy:read + engagement:policy:write → 139. L5-P6 +1 pre_start_requirement:verify → 137. L6-0 −2 assignment:create + assignment:update (grounded-dead removed) -> 138−2=136. L4/P5 +2 offer:read + offer:read:financial -> 136+2=138. L2-I (D1) +1 integration:pipeline-mapping:write -> 135+1=136. L2-F +3 client-selection:create/read/transition; HYG-1 -3 dead orphan scopes.
  });
});

import { ModuleRef } from '@nestjs/core';
import { AramoError } from '@aramo/common';
import { ORG_SIGN_IN_DIRECTORY, orgAuditEventRequestProblem, type OrgSignInDirectory } from '@aramo/org-connections';

import { identityOwnerRef, type IdentityOwnerRef } from '../identity-owner-ref.testing.js';
import { IdentityAuditRepository, type ActorType, type EventType } from '../audit/identity-audit.repository.js';
import type { InProcessAuthorizationOverridable } from '../authorization/in-process-resolver.testing.js';

import { OrgSignInService } from './org-sign-in.service.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 / S4.
//
// auth-service binds ORG_SIGN_IN_DIRECTORY to org-service's sign-in contracts (OrgSignInDirectoryHttpClient,
// signed as `auth`). A spec that boots auth-service's AppModule against a seeded identity database, with no
// org-service to call, overrides the token with THIS: the same OrgSignInService org-service's sign-in
// controllers call, resolved lazily from the app graph (IdentityCoreModule), with caller `auth` passed as
// the org-service guard passes the verified caller; the audit write runs the audit route's own checks
// (allowlist version 2) before the ledger's. The answers (and refusals) are the endpoint's for the same rows.
//
// Interim: the S7 shared contract fake (libs/common/src/lib/testing/, directive R-8) replaces this.

class LazyInProcessSignIn implements OrgSignInDirectory {
  private inner: { svc: OrgSignInService; audit: IdentityAuditRepository } | undefined;

  constructor(private readonly ref: IdentityOwnerRef) {}

  private get c(): { svc: OrgSignInService; audit: IdentityAuditRepository } {
    if (this.inner === undefined) {
      const svc: OrgSignInService | undefined = this.ref.get(OrgSignInService, { strict: false });
      const audit: IdentityAuditRepository | undefined = this.ref.get(IdentityAuditRepository, { strict: false });
      if (svc === undefined || audit === undefined) throw new Error('OrgSignInService is not in the application graph (IdentityCoreModule)');
      this.inner = { svc, audit };
    }
    return this.inner;
  }

  userById: OrgSignInDirectory['userById'] = (id) => this.c.svc.userById(id);
  userByEmail: OrgSignInDirectory['userByEmail'] = (email) => this.c.svc.userByEmail(email);
  tenantsOfUser: OrgSignInDirectory['tenantsOfUser'] = (id) => this.c.svc.tenantsOfUser(id);
  mint: OrgSignInDirectory['mint'] = (q) => this.c.svc.mint(q);
  hostBySlug: OrgSignInDirectory['hostBySlug'] = (slug) => this.c.svc.hostBySlug(slug);
  idpPolicy: OrgSignInDirectory['idpPolicy'] = (req) => this.c.svc.idpDecision(req, req.request_id);
  linkAttachPolicy: OrgSignInDirectory['linkAttachPolicy'] = (req) => this.c.svc.linkAttachPolicy(req);
  activateAccepted: OrgSignInDirectory['activateAccepted'] = (req) => this.c.svc.activateAccepted(req);
  transitionTenantStatus: OrgSignInDirectory['transitionTenantStatus'] = (req) => this.c.svc.transitionTenantStatus('auth', req, req.request_id);
  recordAudit: OrgSignInDirectory['recordAudit'] = async (e) => {
    const problem = orgAuditEventRequestProblem(e, 'auth');
    if (problem !== null) throw new AramoError('VALIDATION_ERROR', 'The audit event is not one this service may record', 400, { requestId: 'in-process', details: { reason: 'invalid_audit_event', field: problem } });
    return this.c.audit.writeEvent({
      tenant_id: e.tenant_id,
      actor_type: e.actor_type as ActorType,
      actor_id: e.actor_id,
      event_type: e.event_type as EventType,
      subject_id: e.subject_id,
      event_payload: e.event_payload,
    });
  };
}

/** TEST SUPPORT ONLY — overrides ORG_SIGN_IN_DIRECTORY with the in-process owner sign-in answers (caller `auth`). */
export function withInProcessOrgSignIn<B extends InProcessAuthorizationOverridable<B>>(builder: B): B {
  return builder.overrideProvider(ORG_SIGN_IN_DIRECTORY).useFactory({
    factory: async (ref: ModuleRef) => new LazyInProcessSignIn(await identityOwnerRef(ref)),
    inject: [ModuleRef],
  });
}

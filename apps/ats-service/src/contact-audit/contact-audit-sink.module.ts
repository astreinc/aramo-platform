import { Global, Module } from '@nestjs/common';
import { CONTACT_AUDIT_SINK } from '@aramo/contact';

import { IdentityContactAuditSink } from './contact-audit-sink.adapter.js';

// CONTACTS-1 SD-11 — binds libs/contact's CONTACT_AUDIT_SINK port to the
// organization audit ledger. @Global so ContactRepository (declared in the contact
// lib module) resolves the token without the lib importing identity. D-7(b) R-4 —
// the writer (AtsOrgAuditWriter) comes from the @Global AtsOrgDirectoryModule.
@Global()
@Module({
  providers: [
    IdentityContactAuditSink,
    { provide: CONTACT_AUDIT_SINK, useExisting: IdentityContactAuditSink },
  ],
  exports: [CONTACT_AUDIT_SINK],
})
export class ContactAuditSinkModule {}

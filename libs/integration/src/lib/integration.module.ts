import { Module } from '@nestjs/common';
import { AuthModule } from '@aramo/auth';
import { AuthorizationModule } from '@aramo/authorization';
import { CommercePlanAccessModule } from '@aramo/commerce-contracts';
import { ImportModule } from '@aramo/import';

import { IntegrationController } from './integration.controller.js';
import { PrismaService } from './prisma/prisma.service.js';
import { IntegrationConnectionRepository } from './connection/integration-connection.repository.js';
import { IntegrationConnectionService } from './connection/integration-connection.service.js';
import { ConnectorDeliveryRepository } from './execution/connector-delivery.repository.js';
import { ConnectorExecutionOrchestrator } from './execution/connector-execution.orchestrator.js';
import { ConnectorExecutionService } from './execution/connector-execution.service.js';
import { ConnectorAdapterRegistry } from './adapter/connector-adapter.registry.js';
import { AwsSecretsManagerAdapter } from './secrets/aws-secrets-manager.adapter.js';
import { ConnectorSecretResolver, CONNECTION_SECRET_LOADER } from './secrets/connector-secret-resolver.js';
import { SECRETS_MANAGER_PORT } from './secrets/secrets-manager.port.js';
import { SECRETS_MANAGER_WRITER } from './secrets/secrets-manager-writer.port.js';
import { ImportServiceHandoff } from './handoff/import-service.handoff.js';
import { REQUISITION_IMPORT_HANDOFF } from './handoff/requisition-import-handoff.port.js';
import { DELIVERY_LEDGER } from './execution/delivery-ledger.port.js';
import { ConnectorAuditLog } from './observability/connector-audit.js';
// L1-D1 (ADR-0030) — external-lifecycle-authority substrate repositories.
import {
  RequisitionLifecycleMappingRepository,
  RequisitionExternalReconciliationRepository,
  RequisitionExternalTransitionProvenanceRepository,
} from './lifecycle/requisition-lifecycle-authority.repository.js';
// L2-I (D1) — Pipeline provider-disposition mapping seam repositories.
import {
  PipelineProviderDispositionMappingRepository,
  ExternalPipelineEpisodeIdentityRepository,
  PipelineExternalReconciliationRepository,
  PipelineExternalTransitionProvenanceRepository,
} from './lifecycle/pipeline-disposition-mapping.repository.js';
// CB-D2-A1 (ADR-0030) — provider-neutral lifecycle-ingress substrate.
import { LifecycleSourceAdapterRegistry } from './lifecycle/lifecycle-source-adapter.registry.js';
import { LifecycleObservationLedgerRepository } from './lifecycle/lifecycle-observation-ledger.repository.js';
import { ExternalRequisitionIdentityRepository } from './lifecycle/external-requisition-identity.repository.js';
// L1-D3-A (R1) — versioned mapping-set ADMINISTRATION (tenant-facing CRUD/activate).
import { RequisitionLifecycleMappingAdminRepository } from './lifecycle/mapping-admin/requisition-lifecycle-mapping-admin.repository.js';
import { RequisitionLifecycleMappingAdminService } from './lifecycle/mapping-admin/requisition-lifecycle-mapping-admin.service.js';
import { RequisitionLifecycleMappingAdminController } from './lifecycle/mapping-admin/requisition-lifecycle-mapping-admin.controller.js';

// IntegrationModule — T8-CONNECTOR-A provider-neutral connector foundation.
//
// Boring, explicit composition root (Architect ruling): each concrete
// implementation is bound exactly ONCE; ports are wired to their impls via
// useExisting (no service-locator, no re-instantiation). Forward edges only:
//   - AuthModule / AuthorizationModule / CommercePlanAccessModule → controller guards
//   - ImportModule → ImportService (the LOCKED canonical P2 handoff)
// libs/integration imports @aramo/import; @aramo/import does NOT import
// @aramo/integration — no cycle. NO real provider adapter is registered here;
// the registry ships EMPTY (Connector-B registers concrete adapters).
@Module({
  imports: [AuthModule, AuthorizationModule, CommercePlanAccessModule, ImportModule],
  controllers: [IntegrationController, RequisitionLifecycleMappingAdminController],
  providers: [
    PrismaService,
    ConnectorAuditLog,
    IntegrationConnectionRepository,
    ConnectorDeliveryRepository,
    AwsSecretsManagerAdapter,
    ImportServiceHandoff,
    ConnectorSecretResolver,
    ConnectorAdapterRegistry,
    ConnectorExecutionOrchestrator,
    IntegrationConnectionService,
    ConnectorExecutionService,
    // L1-D1 (ADR-0030) — external-lifecycle-authority substrate. Pure data-access
    // seams; the governed transition runs through @aramo/requisition, composed by
    // the apps/ats-service reconciler (no requisition write here — HARD PROHIBITION).
    RequisitionLifecycleMappingRepository,
    RequisitionExternalReconciliationRepository,
    RequisitionExternalTransitionProvenanceRepository,
    // L2-I (D1) — Pipeline provider-disposition mapping seam (pure data-access; the
    // governed Pipeline command runs through apps/ats-service, no @aramo/pipeline here — SB-7).
    PipelineProviderDispositionMappingRepository,
    ExternalPipelineEpisodeIdentityRepository,
    PipelineExternalReconciliationRepository,
    PipelineExternalTransitionProvenanceRepository,
    // CB-D2-A1 (ADR-0030) — provider-neutral lifecycle-ingress substrate. The
    // registry ships EMPTY (Connector-B registers concrete lifecycle sources; A1
    // proves it with a fake). The repos are pure data-access seams — no
    // requisition write here (HARD PROHIBITION).
    LifecycleSourceAdapterRegistry,
    LifecycleObservationLedgerRepository,
    ExternalRequisitionIdentityRepository,
    // L1-D3-A (R1) — mapping-set administration (data-access + application service).
    // Pure config administration; no requisition write. The runtime reconciler
    // consumes the ACTIVE set separately (apps/ats-service composition).
    RequisitionLifecycleMappingAdminRepository,
    RequisitionLifecycleMappingAdminService,
    // Port → impl bindings (bound once; no duplicate instances).
    { provide: CONNECTION_SECRET_LOADER, useExisting: IntegrationConnectionRepository },
    { provide: DELIVERY_LEDGER, useExisting: ConnectorDeliveryRepository },
    { provide: SECRETS_MANAGER_PORT, useExisting: AwsSecretsManagerAdapter },
    { provide: SECRETS_MANAGER_WRITER, useExisting: AwsSecretsManagerAdapter },
    { provide: REQUISITION_IMPORT_HANDOFF, useExisting: ImportServiceHandoff },
  ],
  exports: [
    IntegrationConnectionService,
    ConnectorExecutionService,
    ConnectorAdapterRegistry,
    // COMM-B6 — the Secrets Manager READ port, so the composition root can bind a
    // Zoom webhook secret resolver (a secret-resolver, the port's sanctioned
    // consumer category). The secret id is derived server-side from config env,
    // never from client input.
    SECRETS_MANAGER_PORT,
    // COMM-C2B — the Secrets Manager WRITE port, so the composition root can bind
    // the delegated-token custody adapter (Microsoft token bundles → secret store,
    // off Postgres). Server-derived secret ids only; never client input.
    SECRETS_MANAGER_WRITER,
    // CB-D2-FG (R-CREDENTIAL) — exported so the apps/ats-service lifecycle-poll producer
    // can resolve + inject the tenant-bound ephemeral credential per connection.
    ConnectorSecretResolver,
    // L1-D1 — exported so the apps/ats-service reconciler can compose them.
    RequisitionLifecycleMappingRepository,
    RequisitionExternalReconciliationRepository,
    RequisitionExternalTransitionProvenanceRepository,
    // L2-I (D1) — exported so the apps/ats-service Pipeline reconciler-analog + mapping-admin compose them.
    PipelineProviderDispositionMappingRepository,
    ExternalPipelineEpisodeIdentityRepository,
    PipelineExternalReconciliationRepository,
    PipelineExternalTransitionProvenanceRepository,
    // CB-D2-A1 — exported so the apps/ats-service ingress/establishment/producer compose them.
    LifecycleSourceAdapterRegistry,
    LifecycleObservationLedgerRepository,
    ExternalRequisitionIdentityRepository,
    IntegrationConnectionRepository,
    // L1-D3-A — exported so apps/ats-service can compose the admin service (drift test,
    // future composition) and so lib-local specs can resolve it.
    RequisitionLifecycleMappingAdminService,
    RequisitionLifecycleMappingAdminRepository,
  ],
})
export class IntegrationModule {}

import { Module } from '@nestjs/common';
import { AuthModule } from '@aramo/auth';
import { AuthorizationModule } from '@aramo/authorization';
import { CommercePlanAccessModule } from '@aramo/commerce-contracts';

import { ESignatureIntegrationController } from './esignature-integration.controller.js';
import { ESignatureIntegrationService } from './esignature-integration.service.js';
import { SignatureAvailabilityController } from './signature-availability.controller.js';
import { SignatureRoutingModule } from './signature-routing.module.js';

@Module({
  // JwtAuthGuard + RolesGuard + EntitlementGuard — the ATS three-axis guard chain.
  imports: [AuthModule, AuthorizationModule, CommercePlanAccessModule, SignatureRoutingModule],
  controllers: [SignatureAvailabilityController, ESignatureIntegrationController],
  providers: [ESignatureIntegrationService],
})
export class SignatureAvailabilityHttpModule {}

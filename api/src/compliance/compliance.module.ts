import { Module, Global } from '@nestjs/common';
import { ComplianceRulesEngine } from './services/compliance-rules.engine';
import { ComplianceAttestationService } from './services/compliance-attestation.service';
import { SanctionsService } from './services/sanctions.service';
import { ComplianceController } from './controllers/compliance.controller';
import { ComplianceSnapshotService } from './services/compliance-snapshot.service';
import { KycCommitmentService } from './services/kyc-commitment.service';
import { InvestorRejectionExplanationService } from './services/investor-rejection-explanation.service';
import { GovernanceReceiptService } from './services/governance-receipt.service';
import { JurisdictionRuleMigrationService } from './services/jurisdiction-rule-migration.service';
import { AuditModule } from '../audit/audit.module';

@Global()
@Module({
  imports: [AuditModule],
  controllers: [ComplianceController],
  providers: [
    ComplianceRulesEngine,
    ComplianceAttestationService,
    SanctionsService,
    ComplianceSnapshotService,
    KycCommitmentService,
    InvestorRejectionExplanationService,
    GovernanceReceiptService,
    JurisdictionRuleMigrationService,
  ],
  exports: [
    ComplianceRulesEngine,
    ComplianceAttestationService,
    SanctionsService,
    ComplianceSnapshotService,
    KycCommitmentService,
    InvestorRejectionExplanationService,
    GovernanceReceiptService,
    JurisdictionRuleMigrationService,
  ],
})
export class ComplianceModule {}


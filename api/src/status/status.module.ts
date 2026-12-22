import { Module } from '@nestjs/common';
import { OracleModule } from '../oracle/oracle.module';
import { MigrationSafetyModule } from '../migrations/migration-safety.module';
import { HealthModule } from '../health/health.module';
import { StatusService } from './status.service';
import { StatusController } from './status.controller';
import { ReleaseGateService } from './release-gate/release-gate.service';
import { RecoveryEvidenceService } from '../release/recovery-evidence.service';
import { EventSchemaDriftService } from '../common/contracts/event-schema-drift.service';

@Module({
  imports: [OracleModule, MigrationSafetyModule, HealthModule],
  controllers: [StatusController],
  providers: [StatusService, ReleaseGateService, RecoveryEvidenceService, EventSchemaDriftService],
  exports: [StatusService, ReleaseGateService, RecoveryEvidenceService, EventSchemaDriftService],
})
export class StatusModule {}


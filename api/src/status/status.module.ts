import { Module } from '@nestjs/common';
import { OracleModule } from '../oracle/oracle.module';
import { MigrationSafetyModule } from '../migrations/migration-safety.module';
import { HealthModule } from '../health/health.module';
import { StatusService } from './status.service';
import { StatusController } from './status.controller';
import { ReleaseGateService } from './release-gate/release-gate.service';

@Module({
  imports: [OracleModule, MigrationSafetyModule, HealthModule],
  controllers: [StatusController],
  providers: [StatusService, ReleaseGateService],
  exports: [StatusService, ReleaseGateService],
})
export class StatusModule {}


import { Module } from '@nestjs/common';
import { PolicyService } from './policy.service';
import { PolicySimulationService } from './policy-simulation.service';
import { PolicyConfigChangeService } from './policy-config-change.service';
import { PolicyConfigController } from './policy-config.controller';
import { PermissionDiffService } from '../auth/permission-diff.service';
import { ConfigModule } from '../config/config.module';
import { AuditModule } from '../audit/audit.module';

@Module({
  imports: [ConfigModule, AuditModule],
  controllers: [PolicyConfigController],
  providers: [PolicyService, PolicySimulationService, PolicyConfigChangeService, PermissionDiffService],
  exports: [PolicyService, PolicySimulationService, PolicyConfigChangeService, PermissionDiffService],
})
export class PolicyModule {}

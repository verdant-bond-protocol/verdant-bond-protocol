import { Module } from '@nestjs/common';
import { FailuresModule } from '../failures/failures.module';
import { StatusModule } from '../status/status.module';
import { PermissionDiffService } from '../auth/permission-diff.service';
import { WorkflowResilienceService } from './workflow-resilience.service';
import { DependencyFallbackService } from './dependency-fallback.service';
import { DependencyOutageRecoveryService } from './dependency-outage-recovery.service';
import { DependencyOutageController } from './dependency-outage.controller';

/**
 * A single cohesive slice over the existing Failures, Status and RBAC
 * capabilities. It deliberately adds no new persistence layer: all state it
 * surfaces already lives in services that support attribution and rollback.
 */
@Module({
  imports: [FailuresModule, StatusModule],
  controllers: [DependencyOutageController],
  providers: [
    WorkflowResilienceService,
    PermissionDiffService,
    DependencyFallbackService,
    DependencyOutageRecoveryService,
  ],
  exports: [
    WorkflowResilienceService,
    DependencyFallbackService,
    DependencyOutageRecoveryService,
  ],
})
export class ResilienceModule {}

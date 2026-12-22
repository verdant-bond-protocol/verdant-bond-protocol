import { Module } from '@nestjs/common';
import { RecoveryService } from './recovery.service';
import { RecoveryController } from './recovery.controller';
import { RollbackVerificationService } from './rollback-verification.service';
import { IncidentDrillService } from './incident-drill.service';
import { BondStateMachine, CouponStateMachine, SettlementStateMachine } from '../bonds/bond.state-machine';
import { NotificationsModule } from '../notifications/notifications.module';
import { ReconciliationModule } from '../reconciliation/reconciliation.module';
import { OracleModule } from '../oracle/oracle.module';
import { SnapshotRestoreVerificationService } from './snapshot-restore-verification.service';
import { SideEffectCheckpointService } from './side-effect-checkpoint.service';
import { RepairCheckpointService } from './repair-checkpoint.service';
import { ResumableRepairOrchestrator } from './resumable-repair.orchestrator';
import { RepairAdminController } from './repair-admin.controller';

@Module({
  imports: [NotificationsModule, ReconciliationModule, OracleModule],
  controllers: [RecoveryController, RepairAdminController],
  providers: [
    RecoveryService,
    RollbackVerificationService,
    IncidentDrillService,
    SnapshotRestoreVerificationService,
    SideEffectCheckpointService,
    BondStateMachine,
    CouponStateMachine,
    SettlementStateMachine,
    RepairCheckpointService,
    ResumableRepairOrchestrator,
  ],
  exports: [
    RecoveryService,
    RollbackVerificationService,
    IncidentDrillService,
    SnapshotRestoreVerificationService,
    SideEffectCheckpointService,
    RepairCheckpointService,
    ResumableRepairOrchestrator,
  ],
})
export class RecoveryModule {}

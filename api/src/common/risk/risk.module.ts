import { Global, Module } from '@nestjs/common';
import { RiskGuard } from './risk.guard';
import { RiskService } from './risk.service';
import { RiskScoringService } from '../services/risk-scoring.service';

/**
 * Global so that `@UseGuards(RiskGuard)` and `RiskScoringService` can be
 * injected across feature modules while sharing one store (#375, #736).
 */
@Global()
@Module({
  providers: [RiskService, RiskGuard, RiskScoringService],
  exports: [RiskService, RiskGuard, RiskScoringService],
})
export class RiskModule {}

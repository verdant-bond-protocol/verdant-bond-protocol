import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AuthenticatedRequest } from '../common/interfaces/authenticated-request.interface';
import { DEFAULT_FALLBACK_CONFIGS, DependencyType } from './dependency-fallback-config';
import { DependencyOutageRecoveryService } from './dependency-outage-recovery.service';

@Controller('api/v1/resilience/outages')
export class DependencyOutageController {
  constructor(private readonly outageRecovery: DependencyOutageRecoveryService) {}

  @Get()
  getSummary() {
    return this.outageRecovery.getOutageSummary();
  }

  @Post(':dependency/recover')
  @UseGuards(JwtAuthGuard)
  recover(
    @Param('dependency') dependency: DependencyType,
    @Body() body: { simulateHealthy?: boolean } = {},
    @Req() req: AuthenticatedRequest,
  ) {
    if (!DEFAULT_FALLBACK_CONFIGS[dependency]) {
      throw new BadRequestException(`Unknown dependency: ${dependency}`);
    }
    return this.outageRecovery.probeAndRecover(
      dependency,
      async () => body.simulateHealthy ?? true,
      {
        id: req.user?.walletAddress ?? 'anonymous',
        roles: req.user?.roles,
        permissions: req.user?.permissions,
      },
    );
  }
}

import { Controller, Get, HttpStatus, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { HealthService } from './health.service';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AdminGuard } from '../common/guards/admin.guard';

@Controller('health')
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  @Get()
  async getHealth(@Res() res: Response): Promise<void> {
    const report = await this.healthService.getReport();
    const statusCode =
      report.status === 'down'
        ? HttpStatus.SERVICE_UNAVAILABLE
        : HttpStatus.OK;

    res.status(statusCode).json(report);
  }

  /**
   * Dependency-aware, strictly redacted public health status (#717).
   * Unauthenticated and safe for public load balancers / status pages.
   */
  @Get('public')
  async getPublicHealth(@Res() res: Response): Promise<void> {
    const report = await this.healthService.getPublicReport();
    const statusCode =
      report.status === 'down'
        ? HttpStatus.SERVICE_UNAVAILABLE
        : HttpStatus.OK;

    res.setHeader('Cache-Control', 'public, max-age=5');
    res.status(statusCode).json(report);
  }

  @Get('dependencies')
  async getDependencies(@Res() res: Response): Promise<void> {
    const report = await this.healthService.getPublicReport();
    const statusCode =
      report.status === 'down'
        ? HttpStatus.SERVICE_UNAVAILABLE
        : HttpStatus.OK;

    res.status(statusCode).json({
      status: report.status,
      timestamp: report.timestamp,
      dependencies: report.dependencies,
      impactedDependencies: report.impactedDependencies,
    });
  }

  /**
   * Admin-only detailed dependency diagnostics including raw probe errors,
   * latency, attempt counts, and operator overrides (#717).
   */
  @Get('diagnostics')
  @UseGuards(JwtAuthGuard, AdminGuard)
  async getDiagnostics(
    @Req() req: { user?: { walletAddress?: string; roles?: string[] } },
    @Res() res: Response,
  ): Promise<void> {
    const report = await this.healthService.getDetailedReport({
      id: req.user?.walletAddress ?? 'admin',
      isAdmin: true,
      roles: req.user?.roles ?? ['admin'],
    });
    const statusCode =
      report.status === 'down'
        ? HttpStatus.SERVICE_UNAVAILABLE
        : HttpStatus.OK;

    res.status(statusCode).json(report);
  }
}

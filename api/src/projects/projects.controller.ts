import {
  Controller, Get, Post, Put, Body, Param, Query, Req, UseGuards,
  HttpCode, HttpStatus, ParseIntPipe, Optional,
} from '@nestjs/common';
import { ProjectsService } from './projects.service';
import { CertificationHashVerifierService } from './certification-hash-verifier.service';
import { CreateProjectDto } from './dto/create-project.dto';
import { UpdateProjectCertificationsDto } from './dto/update-certifications.dto';
import { PaginationDto } from '../common/dto/pagination.dto';
import {
  ProjectResponse,
  ProjectProvenanceResponse,
  CertificationVersion,
  CertificationHashVerificationResult,
  CouponCertification,
  UpdateCertificationsResponse,
} from './interfaces/project.interface';

import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../common/guards/permissions.guard';
import { RequirePermissions } from '../common/decorators/permissions.decorator';
import { Permission } from '../auth/rbac';
import { IntentGuard } from '../common/guards/intent.guard';
import { RequireIntent } from '../common/decorators/require-intent.decorator';
import { AuthenticatedRequest } from '../common/interfaces/authenticated-request.interface';

@Controller('projects')
export class ProjectsController {
  constructor(
    private readonly projectsService: ProjectsService,
    @Optional() private readonly certificationVerifier?: CertificationHashVerifierService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async register(@Body() dto: CreateProjectDto, @Req() req: any): Promise<ProjectResponse> {
    const ownerAddress = req.user?.walletAddress || req.headers['x-wallet-address'] || '';
    return this.projectsService.register(dto, ownerAddress);
  }

  @Get()
  async findAll(@Query() query: PaginationDto) {
    return this.projectsService.findAll(query.page, query.limit, query.cursor);
  }

  @Get(':id')
  async findOne(
    @Param('id', ParseIntPipe) id: number,
  ): Promise<ProjectResponse> {
    return this.projectsService.findOne(id);
  }

  @Get(':id/provenance')
  async provenance(
    @Param('id', ParseIntPipe) id: number,
  ): Promise<ProjectProvenanceResponse> {
    return this.projectsService.getProvenance(id);
  }

  @Post(':id/approve')
  @UseGuards(JwtAuthGuard, PermissionsGuard, IntentGuard)
  @RequirePermissions(Permission.APPROVE_PROJECT)
  @RequireIntent('approve_project')
  @HttpCode(HttpStatus.OK)
  async approve(
    @Param('id', ParseIntPipe) id: number,
  ): Promise<ProjectResponse> {
    return this.projectsService.approve(id);
  }

  @Post(':id/reject')
  @UseGuards(JwtAuthGuard, PermissionsGuard, IntentGuard)
  @RequirePermissions(Permission.REJECT_PROJECT)
  @RequireIntent('reject_project')
  @HttpCode(HttpStatus.OK)
  async reject(
    @Param('id', ParseIntPipe) id: number,
  ): Promise<ProjectResponse> {
    return this.projectsService.reject(id);
  }

  @Post(':id/documents')
  @HttpCode(HttpStatus.OK)
  async uploadDocuments(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { files: any[] },
  ): Promise<any> {
    return this.projectsService.uploadDocuments(id, body.files || []);
  }

  @Get(':id/export')
  @UseGuards(JwtAuthGuard)
  async exportProject(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: any,
  ): Promise<any> {
    const auditorAddress = req.user?.walletAddress || '';
    return this.projectsService.exportProject(id, auditorAddress);
  }

  @Post(':id/certifications')
  @HttpCode(HttpStatus.CREATED)
  async addCertification(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { cid: string; kind?: 'performance-report' | 'third-party-certification' | 'document' },
  ): Promise<CertificationVersion> {
    return this.projectsService.addCertification(id, body.cid, body.kind ?? 'document');
  }

  /**
   * Idempotent project certification document updates (#459).
   */
  @Put(':id/certifications')
  @HttpCode(HttpStatus.OK)
  async updateCertifications(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateProjectCertificationsDto,
    @Req() req: any,
  ): Promise<UpdateCertificationsResponse> {
    const callerAddress =
      req.user?.walletAddress || req.headers['x-wallet-address'] || '';
    return this.projectsService.updateProjectCertifications(id, dto, callerAddress);
  }


  @Get(':id/certifications')
  async certificationHistory(
    @Param('id', ParseIntPipe) id: number,
  ): Promise<CertificationVersion[]> {
    return this.projectsService.getCertificationHistory(id);
  }

  @Post(':id/certifications/verify')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.APPROVE_PROJECT)
  @HttpCode(HttpStatus.OK)
  async verifyCertificationHash(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { expectedCertificationHash?: string; expectedCertificationCid?: string },
    @Req() req: AuthenticatedRequest,
  ): Promise<CertificationHashVerificationResult> {
    if (!this.certificationVerifier) {
      throw new Error('CertificationHashVerifierService is not configured');
    }
    return this.certificationVerifier.verifyBeforeIssuance({
      numericProjectId: id,
      expectedCertificationHash: body?.expectedCertificationHash,
      expectedCertificationCid: body?.expectedCertificationCid,
      actorAddress: req.user?.walletAddress,
      requireVerification: true,
    });
  }

  @Get(':id/coupon-certification')
  async couponCertification(
    @Param('id', ParseIntPipe) id: number,
    @Query('bondId', ParseIntPipe) bondId: number,
    @Query('periodIndex', ParseIntPipe) periodIndex: number,
  ): Promise<CouponCertification> {
    return this.projectsService.getCouponCertification(id, bondId, periodIndex);
  }

  @Get(':id/documents/:hash')
  async getDocument(
    @Param('id', ParseIntPipe) id: number,
    @Param('hash') hash: string,
  ): Promise<any> {
    return this.projectsService.getDocument(id, hash);
  }

  @Post(':id/documents/:hash/flag-audit')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async flagDocumentAsAudit(
    @Param('id', ParseIntPipe) id: number,
    @Param('hash') hash: string,
    @Body() body: { disputeId?: string },
  ): Promise<any> {
    return this.projectsService.flagDocumentAsAudit(id, hash, body?.disputeId);
  }

  @Post(':id/documents/:hash/escalate')
  @HttpCode(HttpStatus.ACCEPTED)
  async escalateDocument(
    @Param('id', ParseIntPipe) id: number,
    @Param('hash') hash: string,
  ): Promise<any> {
    return this.projectsService.escalateDocument(id, hash);
  }

  @Get(':id/documents/:hash/health')
  async getDocumentHealth(
    @Param('id', ParseIntPipe) id: number,
    @Param('hash') hash: string,
  ): Promise<any> {
    return this.projectsService.getDocumentHealth(id, hash);
  }
}

import { Body, Controller, Headers, Post, UseGuards } from '@nestjs/common';
import { IsInt, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { Idempotent } from '../common/decorators/idempotent.decorator';
import { AdminGuard } from '../common/guards/admin.guard';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { IpfsEvidenceQuorumService } from './ipfs-evidence-quorum.service';

export class CheckEvidenceQuorumDto {
  @IsString()
  @Matches(/^[a-zA-Z0-9]{10,128}$/, { message: 'cid must be a valid alphanumeric IPFS CID' })
  cid!: string;

  @IsOptional()
  @IsString()
  @Matches(/^[0-9a-fA-F]{64}$/, { message: 'expectedSha256Hex must be a 64-character hex digest' })
  expectedSha256Hex?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  requiredQuorum?: number;
}

export class RepairEvidenceQuorumDto extends CheckEvidenceQuorumDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(5)
  maxRetries?: number;
}

@Controller('projects/evidence/quorum')
@UseGuards(JwtAuthGuard, AdminGuard)
export class IpfsEvidenceQuorumController {
  constructor(private readonly quorumService: IpfsEvidenceQuorumService) {}

  @Post('check')
  checkQuorum(@Body() dto: CheckEvidenceQuorumDto) {
    return this.quorumService.checkQuorum(dto);
  }

  @Post('repair')
  @Idempotent()
  repairEvidence(
    @Body() dto: RepairEvidenceQuorumDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.quorumService.repairEvidence({
      ...dto,
      idempotencyKey,
    });
  }
}

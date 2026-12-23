import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  Matches,
  Max,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { BPS_DENOMINATOR, MAX_TRUE_UP_TARGETS } from '../correction-workflow';

/** One bond coupon period receiving a share of the true-up (#607). */
export class TrueUpTargetDto {
  @IsInt()
  @IsPositive()
  bondId: number;

  @IsInt()
  @Min(0)
  periodIndex: number;

  @IsInt()
  @Min(1)
  @Max(BPS_DENOMINATOR)
  shareBps: number;
}

export class HistoricalOracleCorrectionDto {
  @IsNumber()
  @IsPositive()
  reportId: number;

  @IsString()
  @IsNotEmpty()
  projectId: string;

  @IsString()
  @Matches(/^[0-9]+$/, { message: 'correctedCarbonSequestered must be a non-negative integer string' })
  correctedCarbonSequestered: string;

  @IsOptional()
  @IsNumber()
  correctedBiodiversityScore?: number;

  @IsString()
  @IsNotEmpty()
  correctionEvidenceHash: string;

  @IsString()
  @IsNotEmpty()
  reason: string;

  @IsOptional()
  @IsString()
  idempotencyKey?: string;

  @IsOptional()
  @IsBoolean()
  compensateBonds?: boolean;

  /**
   * Where the true-up goes (#607). Shares must sum to 10000 bps. Omitted:
   * the correction is recorded with status PENDING_TARGETS and nothing is
   * posted on-chain until targets are attached via the retry endpoint.
   */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_TRUE_UP_TARGETS)
  @ValidateNested({ each: true })
  @Type(() => TrueUpTargetDto)
  trueUpTargets?: TrueUpTargetDto[];
}

/** POST /oracle/reports/:reportId/corrections/:correctionId/retry (#607). */
export class RetryCorrectionDto {
  /** Only allowed while the correction is PENDING_TARGETS. */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_TRUE_UP_TARGETS)
  @ValidateNested({ each: true })
  @Type(() => TrueUpTargetDto)
  trueUpTargets?: TrueUpTargetDto[];
}

/** POST /oracle/reports/:reportId/corrections/:correctionId/reverse (#607). */
export class ReverseCorrectionDto {
  @IsString()
  @MinLength(10, { message: 'reason must be at least 10 characters' })
  reason: string;
}

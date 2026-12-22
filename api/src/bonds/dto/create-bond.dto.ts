import {
  IsString,
  IsNotEmpty,
  IsNumber,
  IsPositive,
  IsArray,
  IsEnum,
  ArrayNotEmpty,
  IsOptional,
  IsBoolean,
  IsInt,
  Min,
  Matches,
} from 'class-validator';
import { CreditTypeEnum } from '../interfaces/bond.interface';
import { IsValidCouponSchedule } from './coupon-schedule.validator';

export class CreateBondDto {
  @IsString()
  @IsNotEmpty()
  projectId: string;

  @IsNumber()
  @IsPositive()
  faceValue: number;

  @IsArray()
  @ArrayNotEmpty()
  @IsNumber({}, { each: true })
  @IsValidCouponSchedule()
  couponSchedule: number[];

  @IsEnum(CreditTypeEnum)
  creditType: CreditTypeEnum;

  @IsNumber()
  @IsPositive()
  maturityDate: number;

  @IsNumber()
  @IsPositive()
  totalSupply: number;

  /**
   * Optional numeric ProjectRegistry ID used for pre-issuance certification
   * hash verification (#611).
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  numericProjectId?: number;

  /**
   * Optional expected SHA-256 hex digest of the project certification payload (#611).
   */
  @IsOptional()
  @IsString()
  @Matches(/^[a-f0-9]{64}$/i, { message: 'expectedCertificationHash must be a 64-character SHA-256 hex digest' })
  expectedCertificationHash?: string;

  /**
   * Optional specific certification IPFS CID to verify before issuance (#611).
   */
  @IsOptional()
  @IsString()
  expectedCertificationCid?: string;

  /**
   * Explicitly require pre-issuance certification hash verification (#611).
   */
  @IsOptional()
  @IsBoolean()
  requireCertificationVerification?: boolean;
}

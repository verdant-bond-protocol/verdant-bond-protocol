import { IsArray, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, Matches, Min } from 'class-validator';
import { CertificationKind } from '../interfaces/project.interface';

export class UpdateProjectCertificationsDto {
  @IsArray()
  @IsNotEmpty()
  @IsString({ each: true })
  cids: string[];

  @IsOptional()
  @IsIn(['performance-report', 'third-party-certification', 'document'])
  kind?: CertificationKind;

  @IsOptional()
  @IsString()
  idempotencyKey?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  /**
   * Optional optimistic-concurrency check (#659): the `totalVersions` the
   * client last read. If the history has grown since and this request would
   * add a CID, it is refused with 409 instead of merged. Omit it to keep the
   * merge-on-conflict behaviour.
   */
  @IsOptional()
  @IsInt()
  @Min(0)
  expectedVersion?: number;

  /**
   * Optional SHA-256 content hash (64-char hex) for pre-issuance
   * certification integrity verification (#611).
   */
  @IsOptional()
  @IsString()
  @Matches(/^[a-f0-9]{64}$/i, { message: 'contentHash must be a 64-character SHA-256 hex digest' })
  contentHash?: string;
}

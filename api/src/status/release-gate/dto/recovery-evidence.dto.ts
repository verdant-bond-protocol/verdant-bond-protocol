import { IsIn, IsISO8601, IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { RecoveryEvidenceKind, RecoveryEvidenceOutcome } from '../../../release/recovery-evidence';

/** Body of POST /status/release-gate/recovery-evidence (#688). */
export class RecoveryEvidenceDto {
  @IsString()
  @Matches(/^[A-Za-z0-9._:-]{1,128}$/)
  evidenceId: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  migrationId: string;

  @IsIn(['ROLLBACK_DRILL', 'SNAPSHOT_RESTORE'])
  kind: RecoveryEvidenceKind;

  @IsIn(['PASSED', 'FAILED'])
  outcome: RecoveryEvidenceOutcome;

  @IsISO8601()
  capturedAt: string;

  @Matches(/^[a-f0-9]{64}$/, { message: 'reportDigest must be a lowercase sha256 hex digest' })
  reportDigest: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  artifactRef?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  summary?: string;
}

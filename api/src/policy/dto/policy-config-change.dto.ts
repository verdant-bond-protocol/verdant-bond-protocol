import { IsArray, IsInt, IsObject, IsOptional, IsString, Length, Min } from 'class-validator';

/** Body of `PUT /admin/config/policy` (#408). Per-setting rules live in PolicyConfigChangeService. */
export class PolicyConfigChangeDto {
  /** Client-generated id; resend the same id to retry safely. */
  @IsString()
  @Length(1, 128)
  changeId: string;

  @IsString()
  @Length(1, 500)
  reason: string;

  @IsObject()
  updates: Record<string, unknown>;
}

/** Body of `POST /admin/config/policy/rollback` (#408). */
export class PolicyConfigRollbackDto {
  @IsString()
  @Length(1, 128)
  changeId: string;

  @IsString()
  @Length(1, 500)
  reason: string;

  /** The applied change to undo. */
  @IsString()
  @Length(1, 128)
  targetChangeId: string;
}

/** Body of `POST /admin/config/policy/permission-diff/preview` (#726). */
export class PolicyPermissionDiffPreviewDto {
  @IsOptional()
  @IsString()
  @Length(1, 128)
  previewId?: string;

  @IsOptional()
  @IsObject()
  before?: Record<string, string[]>;

  @IsObject()
  after: Record<string, string[]>;
}

/** Body of `POST /admin/config/policy/simulate` (#720). */
export class PolicySimulationRequestDto {
  @IsOptional()
  @IsString()
  @Length(1, 128)
  simulationId?: string;

  @IsObject()
  proposedConfig: Record<string, unknown>;

  @IsOptional()
  @IsArray()
  records?: Array<{
    id?: string;
    bondId: number;
    investorAddress: string;
    amount: string | number;
    timestamp: number;
    jurisdiction?: string;
    tranche?: string;
  }>;

  @IsOptional()
  @IsInt()
  @Min(0)
  maxExamples?: number;

  @IsOptional()
  @IsString()
  @Length(64, 64)
  expectedConfigHash?: string;
}

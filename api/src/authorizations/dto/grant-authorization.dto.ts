import { IsBoolean, IsInt, IsOptional, IsString, Min } from 'class-validator';
import { IsStellarAddress } from '../../common/decorators/is-stellar-address.decorator';

export class GrantAuthorizationDto {
  @IsString()
  @IsStellarAddress()
  subjectAddress: string;

  @IsString()
  scope: string;

  /** Time to live in milliseconds from now. */
  @IsInt()
  @Min(1)
  ttlMs: number;

  /**
   * Mark the grant as a capability for a sensitive action (#660): lifetime
   * capped at one hour, never granted to oneself, renewable only by the
   * grantor. Defaults to false.
   */
  @IsOptional()
  @IsBoolean()
  sensitive?: boolean;
}

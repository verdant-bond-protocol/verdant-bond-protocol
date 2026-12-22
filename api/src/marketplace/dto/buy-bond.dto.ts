import { IsNumber, IsPositive, IsOptional, IsInt, Min, Max, IsString } from 'class-validator';
import { Transform } from 'class-transformer';

export class BuyBondDto {
  @IsNumber()
  @IsPositive()
  orderId: number;

  @IsNumber()
  @IsPositive()
  amount: number;

  @IsNumber()
  @IsPositive()
  maxPrice: number;

  @IsNumber()
  @IsOptional()
  nonce?: number;

  /**
   * Buyer's slippage tolerance in basis points over the best resting ask
   * (#638). Optional; when set, the stricter of this and the tranche's
   * tier cap applies. `0` means "only fill at the best ask".
   */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10000)
  maxPriceImpactBps?: number;

  /**
   * Optional optimistic-concurrency version from `OrderStateService` (#609).
   * When provided, any concurrent order mutation rejects the buy with 409.
   */
  @IsOptional()
  @IsInt()
  @Min(0)
  expectedVersion?: number;

  /**
   * Optional quote snapshot price for stale-state rejection (#609).
   */
  @IsOptional()
  @Transform(({ value }) => (value !== undefined && value !== null ? String(value) : value))
  @IsString()
  expectedPricePerToken?: string;

  /**
   * Optional quote snapshot expiry timestamp (ISO string) for stale-state rejection (#609).
   */
  @IsOptional()
  @IsString()
  expectedExpiresAt?: string;
}

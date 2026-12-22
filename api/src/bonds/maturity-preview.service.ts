import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Address, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';
import { Permission, Role } from '../auth/rbac';
import { ConfigService } from '../config/config.service';
import { toBigIntString } from '../common/utils';
import { ContractService } from '../stellar/contract.service';
import { ContractException } from '../stellar/contract-errors';
import { BondsService } from './bonds.service';
import {
  buildMaturityPreview,
  MaturityPreview,
  MaturityPreviewInputError,
  PeriodState,
} from './maturity-preview';

export interface MaturityPreviewCaller {
  walletAddress?: string;
  roles?: string[];
  permissions?: string[];
}

export interface MaturityPreviewRequest {
  holder: string;
  amount?: string;
}

const TRANSIENT = /(timeout|timed out|econnrefused|econnreset|etimedout|network|socket|temporarily unavailable|429|502|503|504)/i;
export const MATURITY_PREVIEW_MAX_ATTEMPTS = 3;
/** Above this many coupon periods the per-period reads are not worth the RPC load. */
export const MAX_PREVIEW_SCHEDULE_LENGTH = 120;

/**
 * Holders see their own position. Auditors / issuers (export_bond) and
 * maintainers may preview any holder, e.g. for redemption-pool funding.
 */
export function canPreviewHolder(caller: MaturityPreviewCaller | undefined, holder: string): boolean {
  if (!caller?.walletAddress) return false;
  if (caller.walletAddress === holder) return true;
  return (
    (caller.permissions ?? []).includes(Permission.EXPORT_BOND) ||
    (caller.roles ?? []).includes(Role.MAINTAINER)
  );
}

/**
 * Reads the on-chain inputs for a maturity preview (#608). Read-only: it
 * never submits a transaction, so it is always safe to retry.
 */
@Injectable()
export class MaturityPreviewService {
  private readonly logger = new Logger(MaturityPreviewService.name);

  constructor(
    private readonly bondsService: BondsService,
    private readonly contractService: ContractService,
    private readonly configService: ConfigService,
  ) {}

  async preview(
    bondId: number,
    request: MaturityPreviewRequest,
    caller: MaturityPreviewCaller | undefined,
    now: Date = new Date(),
  ): Promise<MaturityPreview> {
    const holder = request.holder;
    try {
      Address.fromString(holder);
    } catch {
      throw new BadRequestException({ code: 'INVALID_PREVIEW_INPUT', message: 'holder must be a valid Stellar address' });
    }
    if (!canPreviewHolder(caller, holder)) {
      throw new ForbiddenException({
        code: 'PREVIEW_FORBIDDEN',
        message: 'You may only preview your own position unless you hold export_bond',
      });
    }

    // Immutable terms may come from the bond cache; mutable state is read fresh.
    const bond = await this.read('get_bond', () => this.bondsService.findOne(bondId));
    if (bond.couponSchedule.length > MAX_PREVIEW_SCHEDULE_LENGTH) {
      throw new BadRequestException({ code: 'PREVIEW_TOO_LONG', message: 'Coupon schedule is too long to preview' });
    }
    const issuer = this.configService.getBondIssuerAddress();
    const engine = this.configService.getCouponEngineAddress();
    const bondArg = nativeToScVal(BigInt(bondId), { type: 'u64' });
    const holderArg = Address.fromString(holder).toScVal();

    const [state, balance, pool, claimable, periods] = await Promise.all([
      this.simulate(issuer, 'get_bond_state', [bondArg]),
      this.simulate(issuer, 'get_holder_balance', [bondArg, holderArg]),
      this.simulate(issuer, 'get_redemption_pool', [bondArg]),
      this.read('claimable_credit_details', () => this.bondsService.getClaimableCreditDetails(bondId, holder)),
      Promise.all(bond.couponSchedule.map((_, i) => this.periodState(engine, bondId, i))),
    ]);
    const stateNative = scValToNative(state) as any;
    const status = String(stateNative?.status ?? stateNative?.[1] ?? bond.status);

    try {
      return buildMaturityPreview({
        bondId,
        holder,
        faceValuePerToken: bond.faceValue,
        maturityDate: bond.maturityDate,
        status,
        couponSchedule: bond.couponSchedule.map(Number),
        holderBalance: toBigIntString(scValToNative(balance)),
        redeemAmount: request.amount,
        redemptionPool: toBigIntString(scValToNative(pool)),
        claimable: claimable.details,
        periods,
        nowSeconds: Math.floor(now.getTime() / 1000),
      });
    } catch (err) {
      if (err instanceof MaturityPreviewInputError) {
        throw new BadRequestException({ code: err.code, message: err.message });
      }
      throw err;
    }
  }

  /** A period that was never opened reads as BondNotFound: that is "pending", not an error. */
  private async periodState(engine: string, bondId: number, index: number): Promise<PeriodState | null> {
    try {
      const raw = await this.simulate(engine, 'get_period_info', [
        nativeToScVal(BigInt(bondId), { type: 'u64' }),
        nativeToScVal(index, { type: 'u32' }),
      ]);
      const info = scValToNative(raw) as any;
      return { periodIndex: index, distributed: Boolean(info?.distributed ?? info?.[4]) };
    } catch (err) {
      if (err instanceof ContractException) return null;
      throw err;
    }
  }

  private simulate(contractAddress: string, method: string, args: xdr.ScVal[]): Promise<xdr.ScVal> {
    return this.read(method, () => this.contractService.simulateCall({ contractAddress, method, args }));
  }

  /**
   * Bounded retry on transient RPC failures only. Contract errors (bond not
   * found, etc.) surface immediately. Exhausted retries become a retryable 503
   * rather than a preview built on missing data.
   */
  private async read<T>(label: string, fn: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= MATURITY_PREVIEW_MAX_ATTEMPTS; attempt++) {
      try {
        return await fn();
      } catch (err: any) {
        lastError = err;
        const transient =
          !(err instanceof ContractException) &&
          !(err instanceof BadRequestException) &&
          TRANSIENT.test(String(err?.message ?? err));
        if (!transient) throw err;
        this.logger.warn(`maturity preview ${label} attempt ${attempt} failed: ${err?.message ?? err}`);
      }
    }
    throw new ServiceUnavailableException({
      code: 'MATURITY_PREVIEW_UNAVAILABLE',
      message: `Could not read ${label} from the ledger; the preview is safe to retry`,
      retryable: true,
      cause: String((lastError as any)?.message ?? lastError),
    });
  }
}

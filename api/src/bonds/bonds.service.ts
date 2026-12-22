import {
  Injectable,
  BadRequestException,
  ForbiddenException,
  GatewayTimeoutException,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ContractService } from '../stellar/contract.service';
import { ContractException } from '../stellar/contract-errors';
import { StellarService } from '../stellar/stellar.service';
import { ComplianceAttestationService } from '../compliance/services/compliance-attestation.service';
import { ComplianceRulesEngine } from '../compliance/services/compliance-rules.engine';
import { ComplianceSnapshotService } from '../compliance/services/compliance-snapshot.service';
import { TrancheType } from '../compliance/interfaces/compliance.interface';
import { NonceService } from '../common/services/nonce.service';
import { RedisService } from '../common/services/redis.service';
import { SigningKeyProvider } from '../common/services/signing-key.provider';
import { HolderIndexService } from './holder-index.service';
import { CreateBondDto } from './dto/create-bond.dto';
import { SubscribeDto } from './dto/subscribe.dto';
import { DistributeCouponDto } from './dto/distribute-coupon.dto';
import { DistributeCouponBatchDto } from './dto/distribute-coupon-batch.dto';
import { ClaimCreditsDto } from './dto/claim-credits.dto';
import { TransferBondDto } from './dto/transfer-bond.dto';
import { RedeemBondDto } from './dto/redeem-bond.dto';
import { nativeToScVal, scValToNative, Address, xdr } from '@stellar/stellar-sdk';
import * as crypto from 'crypto';
import {
  BondResponse,
  BondDetailResponse,
  HeldBondResponse,
  SubscriptionResponse,
  HolderListResponse,
  CouponDistributionResponse,
  CouponBatchStatusResponse,
  CouponBatchDistributionResponse,
  ClaimCreditsResponse,
  ClaimableCreditsResponse,
  TransferResponse,
  UndistributedTotalResponse,
  SweepUndistributedResponse,
  RedeemResponse,
  BondStatusEnum,
  BondMaturityStatusEnum,
  CreditTypeEnum,
  ClaimableCreditDetail,
} from './interfaces/bond.interface';
import { toBigIntString } from '../common/utils';
import { ConfigService } from '../config/config.service';
import { OracleService } from '../oracle/oracle.service';
import { CertificationHashVerifierService } from '../projects/certification-hash-verifier.service';
import { ReportStatus } from '../oracle/interfaces/oracle.interface';
import { HolderDistributionBudgetService } from './holder-distribution-budget.service';


const BOND_ERROR_CODE = {
  NotInitialized: 1,
  Unauthorized: 2,
  InvalidNonce: 3,
  BondNotFound: 4,
  BondAlreadyMatured: 5,
  InsufficientSupply: 6,
  ZeroAmount: 7,
  ProjectNotApproved: 8,
  Overflow: 9,
  ReportNotVerified: 10,
};

@Injectable()
export class BondsService {
  private readonly logger = new Logger(BondsService.name);
  constructor(
    private readonly contractService: ContractService,
    private readonly stellarService: StellarService,
    private readonly nonceService: NonceService,
    private readonly redis: RedisService,
    private readonly signingKeys: SigningKeyProvider,
    private readonly configService: ConfigService,
    private readonly holderIndex: HolderIndexService,
    @Optional() private readonly oracleService?: OracleService,
    @Optional() private readonly complianceAttestation?: ComplianceAttestationService,
    @Optional() private readonly complianceRulesEngine?: ComplianceRulesEngine,
    @Optional() private readonly complianceSnapshots?: ComplianceSnapshotService,
    @Optional() private readonly certificationVerifier?: CertificationHashVerifierService,
  ) {}

  async create(dto: CreateBondDto, actorAddress?: string): Promise<BondResponse> {
    const adminSecret = this.getAdminSecret();
    const adminAddress = this.stellarService.getKeypairFromSecret(adminSecret).publicKey();

    const shouldVerifyCertification =
      Boolean(dto.requireCertificationVerification) ||
      dto.expectedCertificationHash !== undefined ||
      dto.numericProjectId !== undefined;

    if (shouldVerifyCertification) {
      if (!this.certificationVerifier) {
        throw new ServiceUnavailableException(
          'Project certification hash verifier is unavailable; refusing bond issuance fail-closed',
        );
      }
      await this.certificationVerifier.verifyBeforeIssuance({
        numericProjectId: dto.numericProjectId,
        projectHexId: dto.projectId,
        expectedCertificationHash: dto.expectedCertificationHash,
        expectedCertificationCid: dto.expectedCertificationCid,
        actorAddress: actorAddress ?? adminAddress,
        requireVerification: true,
      });
    }

    const nonce = await this.nonceService.next(this.configService.getBondIssuerAddress(), adminAddress);

    const configScVal = this.encodeBondConfig(dto);

    const { result, transactionHash } = await this.contractService.invokeContractMethod(
      this.configService.getBondIssuerAddress(), 'issue_bond', adminSecret,
      [Address.fromString(adminAddress).toScVal(), configScVal],
      adminAddress,
    );

    const bondId = Number(scValToNative(result));
    const bond = await this.buildBondResponse(bondId);
    await this.redis.setEx(`bond:${bondId}`, 300, JSON.stringify(bond));
    return bond;
    return { ...bond, transactionHash };
  }

  async findAll(page = 1, limit = 20) {
    const cacheKey = `bonds:${page}:${limit}`;
    const cached = await this.redis.get(cacheKey);
    if (cached) return JSON.parse(cached);

    const bonds: BondResponse[] = [];
    let total = 0;

    try {
      const countScVal = await this.contractService.simulateCall({
        contractAddress: this.configService.getBondIssuerAddress(), method: 'bond_count', args: [],
      });
      total = Number(scValToNative(countScVal));
    } catch {}

    const start = (page - 1) * limit;
    const end = Math.min(start + limit, total);

    for (let id = 1; id <= total; id++) {
      if (id > start && id <= end) {
        try {
          bonds.push(await this.buildBondResponse(id));
        } catch {}
      }
    }

    const result = {
      data: bonds,
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    };

    await this.redis.setEx(cacheKey, 60, JSON.stringify(result));
    return result;
  }

  async findOne(id: number): Promise<BondResponse> {
    const cached = await this.redis.get(`bond:${id}`);
    if (cached) return JSON.parse(cached);

    const bond = await this.buildBondResponse(id);
    await this.redis.setEx(`bond:${id}`, 300, JSON.stringify(bond));
    return bond;
  }

  async findHeldByAddress(address: string): Promise<HeldBondResponse[]> {
    try {
      Address.fromString(address);
    } catch {
      throw new BadRequestException('Invalid wallet address');
    }

    let total = 0;
    try {
      const countScVal = await this.contractService.simulateCall({
        contractAddress: this.configService.getBondIssuerAddress(), method: 'bond_count', args: [],
      });
      total = Number(scValToNative(countScVal));
    } catch {
      return [];
    }

    const heldBonds: HeldBondResponse[] = [];
    for (let id = 1; id <= total; id++) {
      try {
        const balanceScVal = await this.contractService.simulateCall({
          contractAddress: this.configService.getBondIssuerAddress(), method: 'get_holder_balance',
          args: [nativeToScVal(BigInt(id), { type: 'u64' }), Address.fromString(address).toScVal()],
        });
        const balance = toBigIntString(scValToNative(balanceScVal));
        if (balance !== '0') {
          heldBonds.push({ ...(await this.findOne(id)), balance });
        }
      } catch {}
    }

    return heldBonds;
  }

  async subscribe(id: number, dto: SubscribeDto): Promise<SubscriptionResponse> {
    const investorSecret = this.signingKeys.investorSecret();
    await this.verifySubscriptionEligibility(id, dto);

    const nonce = await this.nonceService.next(this.configService.getBondIssuerAddress(), dto.investorAddress);
    const { transactionHash } = await this.contractService.invokeContractMethod(
      this.configService.getBondIssuerAddress(), 'subscribe', investorSecret,
      [
        Address.fromString(dto.investorAddress).toScVal(),
        nativeToScVal(BigInt(id), { type: 'u64' }),
        nativeToScVal(BigInt(dto.amount), { type: 'i128' }),
      ],
      dto.investorAddress,
    );

    await this.redis.del(`bond:${id}`);
    await this.holderIndex.recordSubscribe(id, dto.investorAddress);
    this.invalidatePortfolio(dto.investorAddress);

    await this.complianceSnapshots?.capture(`bond:${id}:subscription:${transactionHash}`, 'BOND_SUBSCRIBED', id,
      { investorAddress: dto.investorAddress, amount: String(dto.amount), tranche: dto.tranche ?? TrancheType.STANDARD,
        jurisdiction: dto.jurisdiction ?? 'GLOBAL', attestation: dto.attestation?.payload ?? null, transactionHash });

    return { bondId: id, investorAddress: dto.investorAddress, amount: toBigIntString(dto.amount), transactionHash: transactionHash || '' };
  }

  private async verifySubscriptionEligibility(bondId: number, dto: SubscribeDto): Promise<void> {
    const isRestrictedTranche = dto.tranche === TrancheType.RESTRICTED_ACCREDITED;

    // 1. Sanctions check (if compliance rules engine and sanctions service are available)
    if (this.complianceRulesEngine?.getSanctionsService()?.isSanctioned(dto.investorAddress)) {
      throw new ForbiddenException(
        `Investor address ${dto.investorAddress} is blocked under active sanctions screening`,
      );
    }

    // 2. Restricted tranche requires signed attestation
    if (isRestrictedTranche) {
      if (!dto.attestation) {
        throw new ForbiddenException(
          'Restricted tranche requires a signed eligibility attestation issued after KYC completion',
        );
      }
      if (this.complianceAttestation) {
        const verification = this.complianceAttestation.verifyAttestation(dto.attestation, {
          expectedInvestor: dto.investorAddress,
          expectedBondId: bondId,
          expectedTranche: dto.tranche,
        });
        if (!verification.valid) {
          throw new ForbiddenException(
            `Eligibility attestation verification failed: ${verification.reason}`,
          );
        }
      }
    } else if (dto.attestation && this.complianceAttestation) {
      // Optional attestation verification on standard tranches
      const verification = this.complianceAttestation.verifyAttestation(dto.attestation, {
        expectedInvestor: dto.investorAddress,
        expectedBondId: bondId,
        expectedTranche: dto.tranche,
      });
      if (!verification.valid) {
        throw new ForbiddenException(
          `Eligibility attestation verification failed: ${verification.reason}`,
        );
      }
    }

    // 3. Jurisdiction rules evaluation if specified or in attestation
    if (this.complianceRulesEngine && (dto.jurisdiction || dto.attestation)) {
      const jurisdiction = dto.jurisdiction || dto.attestation?.payload?.jurisdiction || 'GLOBAL';
      const decision = this.complianceRulesEngine.evaluateEligibility({
        investorAddress: dto.investorAddress,
        bondId,
        tranche: dto.tranche || TrancheType.STANDARD,
        jurisdiction,
        purchaseAmount: dto.amount != null ? String(dto.amount) : undefined,
        kycRecord: dto.attestation?.payload
          ? {
              status: dto.attestation.payload.kycStatus,
            }
          : undefined,
      });

      if (!decision.eligible) {
        throw new ForbiddenException(
          `Investor eligibility check failed: [${decision.code}] ${decision.reason}`,
        );
      }
    }
  }

  async getHolders(id: number): Promise<HolderListResponse> {
    const holders = await this.holderIndex.getHoldersWithBalances(id);
    return { bondId: id, holders, total: holders.length };
  }

  /**
   * Atomically refresh every panel of a bond's detail (issue #4). Fetches the
   * bond summary, holders, and coupon undistributed total together and derives
   * a single maturity status, so callers never commit a mix of pre- and
   * post-mutation values. `loadedAt` lets the client refresh model detect
   * staleness against its own `lastLoadedAt`.
   */
  async getBondDetail(id: number): Promise<BondDetailResponse> {
    const bond = await this.buildBondResponse(id);
    const [holdersResponse, couponResponse] = await Promise.all([
      this.getHolders(id),
      this.getUndistributedTotal(id),
    ]);

    const now = Math.floor(Date.now() / 1000);
    const reached = bond.status === BondStatusEnum.Matured || now >= bond.maturityDate;
    const secondsUntil = reached ? 0 : bond.maturityDate - now;

    return {
      bond,
      holders: holdersResponse.holders,
      coupon: { undistributedTotal: couponResponse.undistributedTotal },
      maturity: { reached, date: bond.maturityDate, secondsUntil },
      loadedAt: new Date().toISOString(),
    };
  }

  /** Maximum batch size per transaction to guarantee staying within Soroban CPU/resource limits. */
  static readonly MAX_SAFE_BATCH_SIZE = 50;

  async getCouponBatchStatus(bondId: number, periodIndex: number): Promise<CouponBatchStatusResponse> {
    const holderAddresses = await this.holderIndex.getHoldersForCoupon(bondId, { requireFresh: false });
    const totalHolders = holderAddresses.length;

    try {
      const infoRaw = await this.contractService.simulateCall({
        contractAddress: this.configService.getCouponEngineAddress(),
        method: 'get_period_info',
        args: [
          nativeToScVal(BigInt(bondId), { type: 'u64' }),
          nativeToScVal(periodIndex, { type: 'u32' }),
        ],
      });
      const info = scValToNative(infoRaw) as any[];
      // PeriodInfo: [period_index, start_time, end_time, total_credits_earned, distributed, report_id, undistributed]
      const totalCreditsEarned = toBigIntString(info?.[3] ?? 0);
      const distributed = Boolean(info?.[4]);
      const undistributed = toBigIntString(info?.[6] ?? 0);
      const cursor = distributed ? totalHolders : 0;

      return {
        bondId,
        periodIndex,
        cursor,
        totalHolders,
        distributed,
        totalCreditsEarned,
        undistributed,
        remainingHolders: Math.max(0, totalHolders - cursor),
      };
    } catch {
      return {
        bondId,
        periodIndex,
        cursor: 0,
        totalHolders,
        distributed: false,
        totalCreditsEarned: '0',
        undistributed: '0',
        remainingHolders: totalHolders,
      };
    }
  }

  private async submitCouponBatchOnChain(
    id: number,
    periodIndex: number,
    reportId: number,
    holderAddresses: string[],
    offset: number,
    effectiveLimit: number,
    adminSecret: string,
    adminAddress: string,
  ): Promise<CouponBatchDistributionResponse> {
    const nonce = await this.nonceService.next(this.configService.getCouponEngineAddress(), adminAddress);

    const { result, transactionHash } = await this.contractService.invokeContractMethod(
      this.configService.getCouponEngineAddress(),
      'distribute_coupon_batch',
      adminSecret,
      [
        Address.fromString(adminAddress).toScVal(),
        nativeToScVal(BigInt(id), { type: 'u64' }),
        nativeToScVal(periodIndex, { type: 'u32' }),
        xdr.ScVal.scvVec(holderAddresses.map((h) => Address.fromString(h).toScVal())),
        nativeToScVal(BigInt(reportId), { type: 'u64' }),
        nativeToScVal(offset, { type: 'u32' }),
        nativeToScVal(effectiveLimit, { type: 'u32' }),
        nativeToScVal(BigInt(nonce), { type: 'u64' }),
      ],
      adminAddress,
    );

    const parsed = scValToNative(result) as any[];
    const processedCredits = toBigIntString(parsed?.[2] ?? 0);
    const newCursor = offset + effectiveLimit;
    const batchComplete = newCursor >= holderAddresses.length;

    if (batchComplete) {
      await this.complianceSnapshots?.capture(
        `bond:${id}:coupon:${periodIndex}`,
        'COUPON_DISTRIBUTED',
        id,
        {
          periodIndex,
          reportId,
          holderAddresses,
          totalCredits: processedCredits,
          transactionHash,
        },
      );
    }

    return {
      bondId: id,
      periodIndex,
      offset,
      limit: effectiveLimit,
      processedCount: effectiveLimit,
      cursor: newCursor,
      batchComplete,
      totalCredits: processedCredits,
      transactionHash: transactionHash ?? '',
    };
  }

  async distributeCouponBatch(
    id: number,
    dto: DistributeCouponBatchDto,
  ): Promise<CouponBatchDistributionResponse> {
    const adminSecret = this.getAdminSecret();
    const adminAddress = this.stellarService.getKeypairFromSecret(adminSecret).publicKey();

    if (dto.limit > 100) {
      throw new BadRequestException('Batch limit exceeds maximum allowed limit of 100');
    }

    const holderAddresses = await this.holderIndex.getHoldersForCoupon(id, { requireFresh: true });
    if (dto.offset > holderAddresses.length) {
      throw new BadRequestException(
        `Batch offset ${dto.offset} exceeds total holder count ${holderAddresses.length}`,
      );
    }

    if (this.oracleService) {
      const report = await this.oracleService.getReport(dto.reportId);
      if (report.status === ReportStatus.Challenged) {
        throw new BadRequestException(
          `Cannot distribute coupon: report ${report.id} is currently Challenged. ` +
            'Resolve the challenge before distributing.',
        );
      }
      if (report.status === ReportStatus.Rejected) {
        throw new BadRequestException(`Cannot distribute coupon: report ${report.id} was Rejected.`);
      }
    }

    const effectiveLimit = Math.min(dto.limit, holderAddresses.length - dto.offset);

    if (this.distributionBudget) {
      const { result } = await this.distributionBudget.executeBatchWithBudget({
        bondId: id,
        periodIndex: dto.periodIndex,
        offset: dto.offset,
        limit: effectiveLimit,
        totalHolders: holderAddresses.length,
        execute: () =>
          this.submitCouponBatchOnChain(
            id,
            dto.periodIndex,
            dto.reportId,
            holderAddresses,
            dto.offset,
            effectiveLimit,
            adminSecret,
            adminAddress,
          ),
        extractTxHash: (res) => res.transactionHash,
      });
      return result;
    }

    return this.submitCouponBatchOnChain(
      id,
      dto.periodIndex,
      dto.reportId,
      holderAddresses,
      dto.offset,
      effectiveLimit,
      adminSecret,
      adminAddress,
    );
  }

  async distributeCoupon(id: number, dto: DistributeCouponDto): Promise<CouponDistributionResponse> {
    const adminSecret = this.getAdminSecret();
    const adminAddress = this.stellarService.getKeypairFromSecret(adminSecret).publicKey();

    const holderAddresses = await this.holderIndex.getHoldersForCoupon(id, { requireFresh: true });

    if (this.oracleService) {
      const report = await this.oracleService.getReport(dto.reportId);
      if (report.status === ReportStatus.Challenged) {
        throw new BadRequestException(
          `Cannot distribute coupon: report ${report.id} is currently Challenged. ` +
            'Resolve the challenge before distributing.',
        );
      }
      if (report.status === ReportStatus.Rejected) {
        throw new BadRequestException(`Cannot distribute coupon: report ${report.id} was Rejected.`);
      }
    }

    const effectiveBatchSize = this.distributionBudget
      ? this.distributionBudget.getPolicy(id).maxHoldersPerBatch
      : BondsService.MAX_SAFE_BATCH_SIZE;

    if (holderAddresses.length > effectiveBatchSize) {
      if (this.distributionBudget) {
        const runResult = await this.distributionBudget.executeDistributionRun({
          bondId: id,
          periodIndex: dto.periodIndex,
          reportId: dto.reportId,
          totalHolders: holderAddresses.length,
          requestedBatchSize: effectiveBatchSize,
          executeBatch: (offset, limit) =>
            this.submitCouponBatchOnChain(
              id,
              dto.periodIndex,
              dto.reportId,
              holderAddresses,
              offset,
              limit,
              adminSecret,
              adminAddress,
            ),
          extractCursor: (res) => res.cursor,
          extractTotalCredits: (res) => res.totalCredits,
          extractTxHash: (res) => res.transactionHash,
        });

        return {
          bondId: runResult.bondId,
          periodIndex: runResult.periodIndex,
          totalCredits: runResult.totalCredits,
          holderCount: runResult.holderCount,
        };
      }

      let offset = 0;
      let totalCredits = 0n;

      while (offset < holderAddresses.length) {
        const batchLimit = Math.min(
          BondsService.MAX_SAFE_BATCH_SIZE,
          holderAddresses.length - offset,
        );
        const batchResult = await this.distributeCouponBatch(id, {
          periodIndex: dto.periodIndex,
          reportId: dto.reportId,
          offset,
          limit: batchLimit,
        });

        offset = batchResult.cursor;
        totalCredits = BigInt(batchResult.totalCredits);
      }

      return {
        bondId: id,
        periodIndex: dto.periodIndex,
        totalCredits: totalCredits.toString(),
        holderCount: holderAddresses.length,
      };
    }

    const executeSingleDistribution = async () => {
      const nonce = await this.nonceService.next(this.configService.getCouponEngineAddress(), adminAddress);
      void nonce;
      return this.contractService.invokeContractMethod(
        this.configService.getCouponEngineAddress(),
        'distribute_coupon',
        adminSecret,
        [
          Address.fromString(adminAddress).toScVal(),
          nativeToScVal(BigInt(id), { type: 'u64' }),
          nativeToScVal(dto.periodIndex, { type: 'u32' }),
          xdr.ScVal.scvVec(holderAddresses.map((h) => Address.fromString(h).toScVal())),
          nativeToScVal(BigInt(dto.reportId), { type: 'u64' }),
        ],
        adminAddress,
      );
    };

    const { result, transactionHash } = this.distributionBudget
      ? (
          await this.distributionBudget.executeBatchWithBudget({
            bondId: id,
            periodIndex: dto.periodIndex,
            offset: 0,
            limit: holderAddresses.length,
            totalHolders: holderAddresses.length,
            execute: executeSingleDistribution,
            extractTxHash: (res) => res.transactionHash ?? '',
          })
        ).result
      : await executeSingleDistribution();

    const parsed = scValToNative(result) as any[];
    await this.complianceSnapshots?.capture(
      `bond:${id}:coupon:${dto.periodIndex}`,
      'COUPON_DISTRIBUTED',
      id,
      {
        periodIndex: dto.periodIndex,
        reportId: dto.reportId,
        holderAddresses,
        totalCredits: toBigIntString(parsed?.[2] ?? 0),
        transactionHash,
      },
    );
    return {
      bondId: id,
      periodIndex: dto.periodIndex,
      totalCredits: toBigIntString(parsed?.[2] ?? 0),
      holderCount: Number(parsed?.[3] ?? 0),
    };
  }


  async claimCredits(id: number, dto: ClaimCreditsDto): Promise<ClaimCreditsResponse> {
    const investorSecret = this.signingKeys.investorSecret();
    const nonce = await this.nonceService.next(this.configService.getCouponEngineAddress(), dto.investorAddress);

    const { result, transactionHash } = await this.contractService.invokeContractMethod(
      this.configService.getCouponEngineAddress(), 'claim_credits', investorSecret,
      [
        Address.fromString(dto.investorAddress).toScVal(),
        nativeToScVal(BigInt(id), { type: 'u64' }),
      ],
      dto.investorAddress,
    );

    this.invalidatePortfolio(dto.investorAddress);

    return {
      bondId: id,
      investorAddress: dto.investorAddress,
      credits: toBigIntString(scValToNative(result)),
      transactionHash: transactionHash || '',
    };
  }

  async transfer(id: number, dto: TransferBondDto): Promise<TransferResponse> {
    const investorSecret = this.signingKeys.investorSecret();
    const nonce = await this.nonceService.next(this.configService.getBondIssuerAddress(), dto.fromAddress);

    const { transactionHash } = await this.contractService.invokeContractMethod(
      this.configService.getBondIssuerAddress(), 'transfer', investorSecret,
      [
        Address.fromString(dto.fromAddress).toScVal(),
        Address.fromString(dto.toAddress).toScVal(),
        nativeToScVal(BigInt(id), { type: 'u64' }),
        nativeToScVal(BigInt(dto.amount), { type: 'i128' }),
      ],
      dto.fromAddress,
    );

    await this.holderIndex.recordTransfer(id, dto.fromAddress, dto.toAddress);
    this.invalidatePortfolio(dto.fromAddress);
    this.invalidatePortfolio(dto.toAddress);

    return {
      bondId: id,
      fromAddress: dto.fromAddress,
      toAddress: dto.toAddress,
      amount: toBigIntString(dto.amount),
      transactionHash: transactionHash || '',
    };
  }

  /**
   * Operational repair (#117): reconcile the authoritative holder index for a
   * single bond against on-chain balances, rediscovering any out-of-band
   * transfers. Returns the reconciled holder list.
   */
  async reconcileBond(id: number): Promise<HolderListResponse> {
    const holders = await this.holderIndex.reconcileBond(id);
    return { bondId: id, holders, total: holders.length };
  }

  /**
   * Operational repair (#117): reindex every bond against on-chain balances.
   * Use after Redis loss or when direct contract transfers may have occurred.
   */
  async reindexHolders(): Promise<Array<{ bondId: number; total: number }>> {
    let total = 0;
    try {
      const countScVal = await this.contractService.simulateCall({
        contractAddress: this.configService.getBondIssuerAddress(), method: 'bond_count', args: [],
      });
      total = Number(scValToNative(countScVal));
    } catch {}

    const result = await this.holderIndex.reindexAll(total);
    return Object.entries(result).map(([bondId, holders]) => ({ bondId: Number(bondId), total: holders.length }));
  }

  async getUndistributedTotal(id: number): Promise<UndistributedTotalResponse> {
    const resultScVal = await this.contractService.simulateCall({
      contractAddress: this.configService.getCouponEngineAddress(), method: 'get_undistributed_total',
      args: [nativeToScVal(BigInt(id), { type: 'u64' })],
    });

    return {
      bondId: id,
      undistributedTotal: toBigIntString(scValToNative(resultScVal)),
    };
  }

  /**
   * Aggregate of claimable coupon credits for a wallet across every bond it
   * holds. Best-effort: bonds whose coupon engine call fails are skipped so a
   * single unreadable period cannot blank the whole portfolio view.
   */
  async getClaimableCredits(
    address: string,
  ): Promise<Array<{ bondId: number; amount: string }>> {
    try {
      Address.fromString(address);
    } catch {
      throw new BadRequestException('Invalid wallet address');
    }

    const held = await this.findHeldByAddress(address);
    const out: Array<{ bondId: number; amount: string }> = [];
    for (const bond of held) {
      try {
        const scVal = await this.contractService.simulateCall({
          contractAddress: this.configService.getCouponEngineAddress(),
          method: 'claimable_credits',
          args: [nativeToScVal(BigInt(bond.id), { type: 'u64' }), Address.fromString(address).toScVal()],
        });
        const amount = toBigIntString(scValToNative(scVal));
        if (amount !== '0') out.push({ bondId: bond.id, amount });
      } catch {}
    }
    return out;
  }


  /**
   * Itemized claimable-credit provenance for a single holder on a single bond
   * (issue #156). Surfaces every period/report/type line so the UI can group
   * claimable credits exactly as `claim_credits` clears them.
   */
  async getClaimableCreditDetails(
    bondId: number,
    address?: string,
  ): Promise<ClaimableCreditsResponse> {
    if (!address) {
      throw new BadRequestException('Wallet address is required');
    }
    try {
      Address.fromString(address);
    } catch {
      throw new BadRequestException('Invalid wallet address');
    }

    const scVal = await this.contractService.simulateCall({
      contractAddress: this.configService.getCouponEngineAddress(),
      method: 'claimable_credit_details',
      args: [nativeToScVal(BigInt(bondId), { type: 'u64' }), Address.fromString(address).toScVal()],
    });

    const nativeResult = scValToNative(scVal) as any[];
    if (!nativeResult || !nativeResult.length) {
      return { bondId, address, total: '0', details: [] };
    }

    let total = 0n;
    const details = [];

    for (const item of nativeResult) {
      const periodIndex = Number(item.period_index ?? item[0] ?? 0);
      const reportId = Number(item.report_id ?? item[1] ?? 0);
      const startTime = Number(item.start_time ?? item[2] ?? 0);
      const endTime = Number(item.end_time ?? item[3] ?? 0);
      const creditType = String(item.credit_type ?? item[4] ?? '');
      const amount = BigInt(item.amount ?? item[5] ?? 0);
      details.push({
        periodIndex,
        reportId,
        startTime,
        endTime,
        creditType,
        amount: amount.toString(),
      });
      total += amount;
    }

    return {
      bondId,
      address,
      total: total.toString(),
      details,
    };
  }

  /**
   * All credit retirement records belonging to a wallet, used by the portfolio
   * aggregate view.
   */
  async getRetiredCredits(
    address: string,
  ): Promise<Array<{ id: number; bondId: number; amount: string; creditType: string; retiredAt: number }>> {
    try {
      Address.fromString(address);
    } catch {
      throw new BadRequestException('Invalid wallet address');
    }

    const out: Array<{ id: number; bondId: number; amount: string; creditType: string; retiredAt: number }> = [];
    try {
      const countScVal = await this.contractService.simulateCall({
        contractAddress: this.configService.getCreditRetirementAddress(),
        method: 'total_retirements',
        args: [],
      });
      const total = Number(scValToNative(countScVal));
      for (let id = 1; id <= total; id++) {
        try {
          const recScVal = await this.contractService.simulateCall({
            contractAddress: this.configService.getCreditRetirementAddress(),
            method: 'get_retirement_record',
            args: [nativeToScVal(BigInt(id), { type: 'u64' })],
          });
          const record = scValToNative(recScVal) as any[];
          const holder = (record[1] as any)?.toString?.() ?? '';
          if (holder !== address) continue;
          out.push({
            id: Number(record[0]),
            bondId: Number(record[2]),
            amount: toBigIntString(record[3]),
            creditType: record[4] as string,
            retiredAt: Number(record[5]),
          });
        } catch {}
      }
    } catch {}
    return out;
  }

  /** Invalidate the cached portfolio aggregate for a wallet (#116). */
  private invalidatePortfolio(address: string): void {
    if (!address) return;
    this.redis.del(`portfolio:${address}`).catch(() => undefined);
  }

  async sweepUndistributed(id: number): Promise<SweepUndistributedResponse> {
    const adminSecret = this.getAdminSecret();
    const adminAddress = this.stellarService.getKeypairFromSecret(adminSecret).publicKey();
    const nonce = await this.nonceService.next(this.configService.getCouponEngineAddress(), adminAddress);

    const { result, transactionHash } = await this.contractService.invokeContractMethod(
      this.configService.getCouponEngineAddress(), 'sweep_undistributed', adminSecret,
      [
        Address.fromString(adminAddress).toScVal(),
        nativeToScVal(BigInt(id), { type: 'u64' }),
      ],
      adminAddress,
    );

    return {
      bondId: id,
      swept: toBigIntString(scValToNative(result)),
      transactionHash: transactionHash || '',
    };
  }

  async mature(id: number): Promise<BondResponse> {
    const adminSecret = this.getAdminSecret();
    const adminAddress = this.stellarService.getKeypairFromSecret(adminSecret).publicKey();
    const nonce = await this.nonceService.next(this.configService.getBondIssuerAddress(), adminAddress);

    let transactionHash: string | undefined;
    try {
      ({ transactionHash } = await this.contractService.invokeContractMethod(
        this.configService.getBondIssuerAddress(), 'mature_bond', adminSecret,
        [Address.fromString(adminAddress).toScVal(), nativeToScVal(BigInt(id), { type: 'u64' })],
        adminAddress,
      ));
    } catch (error) {
      throw this.mapBondError(error, id);
    }

    await this.redis.del(`bond:${id}`);
    await this.redis.delPattern('portfolio:*').catch(() => undefined);
    const bond = await this.buildBondResponse(id);
    await this.complianceSnapshots?.capture(`bond:${id}:matured`, 'BOND_MATURED', id,
      { bond, transactionHash });
    return bond;
  }

  async redeem(id: number, dto: RedeemBondDto): Promise<RedeemResponse> {
    const investorSecret = this.signingKeys.investorSecret();
    const issuer = this.configService.getBondIssuerAddress();
    const nonce = await this.nonceService.next(issuer, dto.investorAddress);
    // #644: `redeem` has no on-chain duplicate guard, so a blind retry after an
    // in-doubt timeout could redeem twice. Snapshot the holder's contract
    // nonce first; it advances only when a redeem is actually applied.
    const nonceBefore = await this.readContractNonce(issuer, dto.investorAddress);

    let transactionHash: string | undefined;
    let reconciled = false;
    try {
      ({ transactionHash } = await this.contractService.invokeContractMethod(
        issuer, 'redeem', investorSecret,
        [
          Address.fromString(dto.investorAddress).toScVal(),
          nativeToScVal(BigInt(id), { type: 'u64' }),
          nativeToScVal(BigInt(dto.amount), { type: 'i128' }),
        ],
        dto.investorAddress,
      ));
    } catch (error) {
      if (!(error instanceof GatewayTimeoutException)) {
        throw this.mapBondError(error, id);
      }
      const outcome = await this.reconcileInDoubt(issuer, dto.investorAddress, nonceBefore);
      if (outcome === 'not_applied') {
        throw new ServiceUnavailableException(
          'Redemption was not applied on-ledger after a network timeout; it is safe to retry.',
        );
      }
      if (outcome === 'unknown') {
        // Cannot prove either way: keep the 504 so the caller reconciles
        // (GET holdings) before retrying, rather than risk a double redeem.
        this.logger.error(`Redemption for bond ${id} by ${dto.investorAddress} is in-doubt and could not be reconciled`);
        throw error;
      }
      reconciled = true;
      this.logger.warn(`Redemption for bond ${id} by ${dto.investorAddress} confirmed applied after timeout`);
    }

    this.invalidatePortfolio(dto.investorAddress);
    await this.redis.del(`bond:${id}`);

    return {
      bondId: id,
      investorAddress: dto.investorAddress,
      amount: toBigIntString(dto.amount),
      transactionHash: transactionHash || '',
      status: 'Redeemed',
      ...(reconciled ? { reconciled: true } : {}),
    };
  }

  /** Reads a holder's replay-protection nonce from a contract; undefined if unreadable. */
  private async readContractNonce(contractAddress: string, holder: string): Promise<number | undefined> {
    try {
      const value = await this.contractService.simulateCall({
        contractAddress,
        method: 'get_nonce',
        args: [Address.fromString(holder).toScVal()],
      });
      const nonce = Number(scValToNative(value));
      return Number.isSafeInteger(nonce) ? nonce : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Decides whether a timed-out call was applied by comparing the holder's
   * contract nonce before and after (#644). Soroban reverts failed calls
   * entirely, so the nonce advances only on success; the NonceService lock
   * serialises this API's calls per holder, so no other API call can have
   * advanced it in between.
   */
  private async reconcileInDoubt(
    contractAddress: string,
    holder: string,
    nonceBefore: number | undefined,
  ): Promise<'applied' | 'not_applied' | 'unknown'> {
    if (nonceBefore === undefined) return 'unknown';
    const nonceAfter = await this.readContractNonce(contractAddress, holder);
    if (nonceAfter === undefined) return 'unknown';
    return nonceAfter > nonceBefore ? 'applied' : 'not_applied';
  }

  private encodeBondConfig(dto: CreateBondDto): xdr.ScVal {
    return xdr.ScVal.scvVec([
      xdr.ScVal.scvBytes(Buffer.from(dto.projectId, 'hex')),
      nativeToScVal(BigInt(dto.faceValue), { type: 'i128' }),
      xdr.ScVal.scvVec(dto.couponSchedule.map((ts) => nativeToScVal(BigInt(ts), { type: 'u64' }))),
      nativeToScVal(dto.creditType, { type: 'symbol' }),
      nativeToScVal(BigInt(dto.maturityDate), { type: 'u64' }),
      nativeToScVal(BigInt(dto.totalSupply), { type: 'i128' }),
    ]);
  }

  async previewSubscribe(
    id: number,
    amount: number,
  ): Promise<{ remaining_supply: number; requested_amount: number; expected_failure: string | null }> {
    const rawResult = await this.contractService.simulateCall({
      contractAddress: this.configService.getBondIssuerAddress(),
      method: 'preview_subscribe',
      args: [
        nativeToScVal(BigInt(id), { type: 'u64' }),
        nativeToScVal(BigInt(amount), { type: 'i128' }),
      ],
    });
    const parsed = scValToNative(rawResult);
    return {
      remaining_supply: Number(parsed?.remaining_supply ?? 0),
      requested_amount: Number(parsed?.requested_amount ?? amount),
      expected_failure: parsed?.expected_failure != null ? String(parsed.expected_failure) : null,
    };
  }

  private async buildBondResponse(id: number): Promise<BondResponse> {
    const configScVal = await this.contractService.simulateCall({
      contractAddress: this.configService.getBondIssuerAddress(), method: 'get_bond',
      args: [nativeToScVal(BigInt(id), { type: 'u64' })],
    });
    const config = scValToNative(configScVal) as any[];

    const stateScVal = await this.contractService.simulateCall({
      contractAddress: this.configService.getBondIssuerAddress(), method: 'get_bond_state',
      args: [nativeToScVal(BigInt(id), { type: 'u64' })],
    });
    const state = scValToNative(stateScVal) as any[];

    const status = state[1] as BondStatusEnum;
    const maturityDate = Number(config[4]);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const maturityStatus =
      status === BondStatusEnum.Matured || nowSeconds >= maturityDate
        ? BondMaturityStatusEnum.Matured
        : BondMaturityStatusEnum.Active;

    return {
      id,
      projectId: Buffer.from(config[0] as Uint8Array).toString('hex'),
      faceValue: toBigIntString(config[1]),
      couponSchedule: (config[2] as any[]).map((v: bigint) => toBigIntString(v)),
      creditType: config[3] as CreditTypeEnum,
      maturityDate,
      maturityStatus,
      totalSupply: toBigIntString(config[5]),
      totalSubscribed: toBigIntString(state[0]),
      status,
      createdAt: new Date(Number(state[2]) * 1000).toISOString(),
    };
  }

  private mapBondError(error: unknown, bondId: number): any {
    if (error instanceof ContractException) {
      const code = error.rawErrorCode as number | undefined;
      if (code === BOND_ERROR_CODE.BondAlreadyMatured) {
        return new BadRequestException(`Bond ${bondId} is already matured`);
      }
      if (code === BOND_ERROR_CODE.BondNotFound) {
        return new BadRequestException(`Bond ${bondId} not found`);
      }
      // Preserve the ContractException (itself a 400) so the stable code and
      // its retry classification reach API consumers (#641). Re-wrapping it
      // in a plain BadRequestException used to collapse e.g.
      // BOND_REDEMPTION_UNDERFUNDED into a generic VALIDATION_FAILED.
      return error;
    }

    if (error instanceof Error) {
      return error;
    }

    return new BadRequestException('Failed to mature bond');
  }

  async exportBond(bondId: number, auditorAddress: string): Promise<any> {
    // 1. Fetch bond config & state
    const configScVal = await this.contractService.simulateCall({
      contractAddress: this.configService.getBondIssuerAddress(),
      method: 'get_bond',
      args: [nativeToScVal(BigInt(bondId), { type: 'u64' })],
    });
    const config = scValToNative(configScVal) as any[];
    if (!config || config.length === 0) {
      throw new BadRequestException('Bond not found');
    }

    const stateScVal = await this.contractService.simulateCall({
      contractAddress: this.configService.getBondIssuerAddress(),
      method: 'get_bond_state',
      args: [nativeToScVal(BigInt(bondId), { type: 'u64' })],
    });
    const state = scValToNative(stateScVal) as any[];

    const bondData = {
      id: bondId,
      projectRegistryId: Buffer.from(config[0] as Uint8Array).toString('hex'),
      faceValue: toBigIntString(config[1]),
      couponSchedule: (config[2] as any[]).map((t) => Number(t)),
      creditType: config[3],
      maturityDate: Number(config[4]),
      totalSupply: toBigIntString(config[5]),
      totalSubscribed: toBigIntString(state[0]),
      status: state[1],
      createdAt: new Date(Number(state[2]) * 1000).toISOString(),
    };

    // 2. Lifecycle events
    const lifecycleEvents: any[] = [
      {
        event: 'ISSUED',
        timestamp: bondData.createdAt,
        details: { totalSupply: bondData.totalSupply },
      },
    ];
    if (Number(state[1]) === 1) { // Matured
      lifecycleEvents.push({
        event: 'MATURED',
        timestamp: new Date(Number(config[4]) * 1000).toISOString(),
        details: {},
      });
    }

    // 3. Holders list
    const holdersResponse = await this.getHolders(bondId);
    const holders = holdersResponse.holders || [];

    // 4. Coupon distributions
    const couponDistributions: any[] = [];
    const scheduleLength = bondData.couponSchedule.length;
    for (let period = 0; period < scheduleLength; period++) {
      try {
        const periodInfoScVal = await this.contractService.simulateCall({
          contractAddress: this.configService.getCouponEngineAddress(),
          method: 'get_period_info',
          args: [
            nativeToScVal(BigInt(bondId), { type: 'u64' }),
            nativeToScVal(period, { type: 'u32' }),
          ],
        });
        const periodInfo = scValToNative(periodInfoScVal) as any[];
        if (periodInfo && periodInfo[4]) { // distributed is true
          couponDistributions.push({
            periodIndex: Number(periodInfo[0]),
            startTime: Number(periodInfo[1]),
            endTime: Number(periodInfo[2]),
            totalCreditsEarned: toBigIntString(periodInfo[3]),
            reportId: Number(periodInfo[5]),
            undistributed: toBigIntString(periodInfo[6]),
          });
        }
      } catch {}
    }

    // 5. Credit retirements
    const retirements: any[] = [];
    try {
      const countScVal = await this.contractService.simulateCall({
        contractAddress: this.configService.getCreditRetirementAddress(),
        method: 'total_retirements',
        args: [],
      });
      const totalRetirements = Number(scValToNative(countScVal));
      for (let retId = 1; retId <= totalRetirements; retId++) {
        try {
          const recScVal = await this.contractService.simulateCall({
            contractAddress: this.configService.getCreditRetirementAddress(),
            method: 'get_retirement_record',
            args: [nativeToScVal(BigInt(retId), { type: 'u64' })],
          });
          const record = scValToNative(recScVal) as any[];
          if (Number(record[2]) === bondId) {
            retirements.push({
              id: Number(record[0]),
              holder: (record[1] as any).toString?.() || '',
              amount: toBigIntString(record[3]),
              creditType: record[4],
              retiredAt: Number(record[5]),
              certificateIpfsHash: Buffer.from(record[6] as Uint8Array).toString('hex'),
            });
          }
        } catch {}
      }
    } catch {}

    // 6. Construct payload & checksum
    const payload: any = {
      generationMetadata: {
        timestamp: new Date().toISOString(),
        exporterAddress: auditorAddress || 'system',
        version: '1.0.0',
      },
      bond: bondData,
      lifecycleEvents,
      holders,
      couponDistributions,
      retirements,
    };

    // Calculate sha256 checksum over sorted payload fields
    const sortedData = JSON.stringify(payload, Object.keys(payload).sort());
    payload.generationMetadata.checksum = crypto
      .createHash('sha256')
      .update(sortedData)
      .digest('hex');

    return payload;
  }

  private getAdminSecret(): string {
    return this.signingKeys.adminSecret();
  }
}

/** Coerce a bigint/number SCVal field into a JS number. */
function toNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  return Number(value ?? 0);
}

/**
 * Defensively decode a single `ClaimableCreditDetail` tuple. The contracttype
 * struct round-trips as either an object (map form) or a positional array,
 * depending on the XDR encoder version.
 */
function decodeClaimableCreditDetail(raw: unknown): ClaimableCreditDetail {
  if (Array.isArray(raw)) {
    const [periodIndex, reportId, startTime, endTime, creditType, amount] = raw;
    return {
      periodIndex: toNumber(periodIndex),
      reportId: toNumber(reportId),
      startTime: toNumber(startTime),
      endTime: toNumber(endTime),
      creditType: String(creditType),
      amount: toBigIntString(amount),
    };
  }

  const entry = (raw ?? {}) as Record<string, unknown>;
  const pick = (key: string) => entry[key] ?? entry[toCamelCase(key)];
  return {
    periodIndex: toNumber(pick('period_index')),
    reportId: toNumber(pick('report_id')),
    startTime: toNumber(pick('start_time')),
    endTime: toNumber(pick('end_time')),
    creditType: String(pick('credit_type') ?? ''),
    amount: toBigIntString(toBigint(pick('amount'))),
  };
}

function toCamelCase(key: string): string {
  return key.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

/** Coerce an SCVal amount field into a bigint for string serialization. */
function toBigint(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return BigInt(Math.trunc(value));
  if (typeof value === 'string') {
    try {
      return BigInt(value);
    } catch {
      return 0n;
    }
  }
  return 0n;
}

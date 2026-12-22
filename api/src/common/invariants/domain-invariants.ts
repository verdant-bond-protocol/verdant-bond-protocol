import { StrKey } from '@stellar/stellar-sdk';

/**
 * Domain invariants for the Verdant Bond Protocol.
 *
 * Each invariant asserts a constraint that the domain model must never violate
 * through any API, UI, worker, or contract path. If any invariant is breached,
 * the system is in an impossible state and the violation must be investigated.
 *
 * See: https://github.com/verdant-bond-protocol/verdant-bond-protocol/issues/262
 * and https://github.com/verdant-bond-protocol/verdant-bond-protocol/issues/704
 */

const INTEGER_STRING_PATTERN = /^-?\d+$/;

function parseStrictBigInt(value: string, fieldName: string): { ok: true; value: bigint } | { ok: false; error: string } {
  if (typeof value !== 'string' || !INTEGER_STRING_PATTERN.test(value.trim())) {
    return { ok: false, error: `${fieldName} ("${String(value)}") is not a valid base-10 integer string` };
  }
  return { ok: true, value: BigInt(value.trim()) };
}

export interface BalanceOwnershipSnapshot {
  bondId: number;
  totalSupply: string;
  totalSubscribed: string;
  holders: ReadonlyArray<{ address: string; balance: string; escrowed?: string }>;
  resourceOwners?: ReadonlyArray<{ resourceId: string; ownerAddress: string }>;
  actorAddress?: string;
  adminAddress?: string;
  /** When true, enforces full SEP-23 CRC16-XModem StrKey checksum validation. */
  strictStrKey?: boolean;
  /** When true, allows Soroban C-addresses in addition to G-addresses. */
  allowContractAddresses?: boolean;
}

export interface BalanceOwnershipInvariantReport {
  ok: boolean;
  bondId: number;
  checkedCount: number;
  holderCount: number;
  computedTotalSubscribed: string;
  violations: InvariantResult[];
  results: InvariantResult[];
}

export interface InvariantResult {
  name: string;
  passed: boolean;
  message: string;
  code: string;
}

export type InvariantCheck = () => InvariantResult | Promise<InvariantResult>;

/**
 * Bond lifecycle invariants.
 */
export const bondLifecycleInvariants = {
  /**
   * INV-001: A bond's totalSubscribed can never exceed its totalSupply.
   * The contract enforces this at the Soroban level, but this invariant
   * catches any drift between on-chain state and the API's cached view.
   */
  async subscribedDoesNotExceedSupply(
    totalSubscribed: string,
    totalSupply: string,
  ): Promise<InvariantResult> {
    const subscribed = parseStrictBigInt(totalSubscribed, 'totalSubscribed');
    const supply = parseStrictBigInt(totalSupply, 'totalSupply');
    const passed =
      subscribed.ok &&
      supply.ok &&
      subscribed.value >= 0n &&
      supply.value >= 0n &&
      subscribed.value <= supply.value;
    return {
      name: 'INV-001: subscribed <= totalSupply',
      passed,
      message: passed
        ? `totalSubscribed (${totalSubscribed}) does not exceed totalSupply (${totalSupply})`
        : !subscribed.ok
          ? subscribed.error
          : !supply.ok
            ? supply.error
            : subscribed.value < 0n || supply.value < 0n
              ? `totalSubscribed (${totalSubscribed}) and totalSupply (${totalSupply}) must be non-negative`
              : `totalSubscribed (${totalSubscribed}) exceeds totalSupply (${totalSupply}): impossible state`,
      code: 'INV-001',
    };
  },

  /**
   * INV-002: A matured bond must have status Matured.
   * A bond whose maturity date has elapsed cannot remain Active.
   */
  async maturedBondHasMaturedStatus(
    status: string,
    maturityDate: number,
    maturityStatus: string,
  ): Promise<InvariantResult> {
    const now = Math.floor(Date.now() / 1000);
    const isPastMaturity = now >= maturityDate;
    const isMaturedOnChain = status === 'Matured';
    const expectedMaturityStatus = (isPastMaturity || isMaturedOnChain) ? 'Matured' : 'Active';
    const passed = maturityStatus === expectedMaturityStatus;
    return {
      name: 'INV-002: maturityStatus matches bond lifecycle',
      passed,
      message: passed
        ? `maturityStatus (${maturityStatus}) is consistent with bond lifecycle`
        : `maturityStatus (${maturityStatus}) is inconsistent: expected ${expectedMaturityStatus} for bond with maturityDate ${maturityDate} and status ${status}`,
      code: 'INV-002',
    };
  },

  /**
   * INV-003: A bond with status Defaulted must not have any active coupon distributions.
   * Defaulted bonds are ineligible for coupon distribution.
   */
  async defaultedBondHasNoActiveCoupons(
    status: string,
    hasActiveDistributions: boolean,
  ): Promise<InvariantResult> {
    const passed = !(status === 'Defaulted' && hasActiveDistributions);
    return {
      name: 'INV-003: defaulted bonds have no active distributions',
      passed,
      message: passed
        ? 'Defaulted bond has no active coupon distributions'
        : 'Defaulted bond has active coupon distributions: impossible state',
      code: 'INV-003',
    };
  },
};

/**
 * Ownership and balance invariants.
 */
export const ownershipInvariants = {
  /**
   * INV-004: No holder can have a zero or negative balance for a bond they
   * are listed as holding in the holder index.
   */
  async holderBalanceIsPositive(
    holderAddress: string,
    balance: string,
  ): Promise<InvariantResult> {
    const parsedBalance = parseStrictBigInt(balance, 'balance');
    const passed = parsedBalance.ok && parsedBalance.value > 0n;
    return {
      name: 'INV-004: holder balance must be positive',
      passed,
      message: passed
        ? `Holder ${holderAddress} has positive balance (${balance})`
        : parsedBalance.ok
          ? `Holder ${holderAddress} has non-positive balance (${balance}) in holder index: impossible state`
          : parsedBalance.error,
      code: 'INV-004',
    };
  },

  /**
   * INV-005: The sum of all individual holder balances for a bond must equal
   * the bond's totalSubscribed amount. This ensures no tokens are lost or
   * created outside the holder index.
   */
  async holderBalancesSumEqualsTotalSubscribed(
    holderBalances: Record<string, string>,
    totalSubscribed: string,
  ): Promise<InvariantResult> {
    let sum = 0n;
    for (const [address, balance] of Object.entries(holderBalances)) {
      const parsedBalance = parseStrictBigInt(balance, `holderBalances[${address}]`);
      if (!parsedBalance.ok) {
        return {
          name: 'INV-005: sum of holder balances equals totalSubscribed',
          passed: false,
          message: parsedBalance.error,
          code: 'INV-005',
        };
      }
      sum += parsedBalance.value;
    }
    const parsedTotal = parseStrictBigInt(totalSubscribed, 'totalSubscribed');
    if (!parsedTotal.ok) {
      return {
        name: 'INV-005: sum of holder balances equals totalSubscribed',
        passed: false,
        message: parsedTotal.error,
        code: 'INV-005',
      };
    }
    const total = parsedTotal.value;
    const passed = sum === total;
    return {
      name: 'INV-005: sum of holder balances equals totalSubscribed',
      passed,
      message: passed
        ? `Sum of holder balances (${sum}) equals totalSubscribed (${totalSubscribed})`
        : `Sum of holder balances (${sum}) does not equal totalSubscribed (${totalSubscribed}): possible token loss/creation`,
      code: 'INV-005',
    };
  },

  /**
   * INV-006: A bond cannot be held by an address that is not a known,
   * validated Stellar address.
   */
  async holderAddressIsValid(address: string): Promise<InvariantResult> {
    const isValid = address.startsWith('G') && address.length === 56;
    return {
      name: 'INV-006: holder address is a valid Stellar address',
      passed: isValid,
      message: isValid
        ? `Holder address ${address} is a valid Stellar address`
        : `Holder address ${address} is not a valid Stellar address: impossible state`,
      code: 'INV-006',
    };
  },

  /**
   * INV-012 (#704): Cryptographic SEP-23 Stellar StrKey verification.
   * Validates version byte, base32 encoding, and CRC16-XModem checksum using
   * `@stellar/stellar-sdk` `StrKey` (`G...` Ed25519 public key, optional `C...`
   * Soroban contract, optional `M...` muxed account) in O(1) time and O(1) space.
   */
  async holderAddressStrKeyIsValid(
    address: string,
    allowContract = false,
    allowMuxed = false,
  ): Promise<InvariantResult> {
    const isEd25519 = typeof address === 'string' && StrKey.isValidEd25519PublicKey(address);
    const isContract = allowContract && typeof address === 'string' && StrKey.isValidContract(address);
    const isMuxed = allowMuxed && typeof address === 'string' && StrKey.isValidMed25519PublicKey(address);
    const passed = isEd25519 || isContract || isMuxed;
    const kind = isContract ? 'contract' : isMuxed ? 'muxed' : 'ed25519';
    return {
      name: 'INV-012: holder address passes SEP-23 StrKey checksum',
      passed,
      message: passed
        ? `Address ${address} passed SEP-23 StrKey validation (${kind})`
        : `Address "${String(address)}" failed SEP-23 StrKey validation`,
      code: 'INV-012',
    };
  },

  /**
   * INV-013 (#704): Conservation of balances across state transitions.
   * Verifies sum(after) - sum(before) === expectedDelta with exact BigInt
   * arithmetic and rejects negative or malformed balances.
   * Time: O(|before| + |after|), Space: O(1) auxiliary.
   */
  async balancesConservedAcrossTransition(
    beforeBalances: Record<string, string>,
    afterBalances: Record<string, string>,
    expectedDelta = '0',
  ): Promise<InvariantResult> {
    const parsedDelta = parseStrictBigInt(expectedDelta, 'expectedDelta');
    if (!parsedDelta.ok) {
      return {
        name: 'INV-013: balances conserved across state transition',
        passed: false,
        message: parsedDelta.error,
        code: 'INV-013',
      };
    }

    let beforeSum = 0n;
    for (const [addr, raw] of Object.entries(beforeBalances)) {
      const parsed = parseStrictBigInt(raw, `beforeBalances[${addr}]`);
      if (!parsed.ok || parsed.value < 0n) {
        return {
          name: 'INV-013: balances conserved across state transition',
          passed: false,
          message: parsed.ok
            ? `Negative before balance for ${addr}: ${raw}`
            : parsed.error,
          code: 'INV-013',
        };
      }
      beforeSum += parsed.value;
    }

    let afterSum = 0n;
    for (const [addr, raw] of Object.entries(afterBalances)) {
      const parsed = parseStrictBigInt(raw, `afterBalances[${addr}]`);
      if (!parsed.ok || parsed.value < 0n) {
        return {
          name: 'INV-013: balances conserved across state transition',
          passed: false,
          message: parsed.ok
            ? `Negative after balance for ${addr}: ${raw}`
            : parsed.error,
          code: 'INV-013',
        };
      }
      afterSum += parsed.value;
    }

    const actualDelta = afterSum - beforeSum;
    const passed = actualDelta === parsedDelta.value;
    return {
      name: 'INV-013: balances conserved across state transition',
      passed,
      message: passed
        ? `Balance delta (${actualDelta}) matches expectedDelta (${parsedDelta.value})`
        : `Balance conservation breach: before=${beforeSum}, after=${afterSum}, actualDelta=${actualDelta}, expectedDelta=${parsedDelta.value}`,
      code: 'INV-013',
    };
  },

  /**
   * INV-014 (#704): Unique canonical ownership & mutation authorization.
   * Ensures each resource has exactly one non-empty owner (no duplicate
   * conflicting claims) and that a mutating actor is either the owner or admin.
   * Time: O(R) for R ownership entries, Space: O(R) for uniqueness map.
   */
  async ownershipUniqueAndAuthorized(
    resourceOwners: ReadonlyArray<{ resourceId: string; ownerAddress: string }>,
    resourceId: string,
    actorAddress: string,
    adminAddress?: string,
  ): Promise<InvariantResult> {
    const ownerByResource = new Map<string, string>();
    for (const entry of resourceOwners) {
      const id = entry.resourceId?.trim();
      const owner = entry.ownerAddress?.trim();
      if (!id || !owner) {
        return {
          name: 'INV-014: resource ownership is unique and authorized',
          passed: false,
          message: 'Ownership entry has blank resourceId or ownerAddress',
          code: 'INV-014',
        };
      }
      const existing = ownerByResource.get(id);
      if (existing !== undefined) {
        return {
          name: 'INV-014: resource ownership is unique and authorized',
          passed: false,
          message: `Duplicate ownership entry detected for resource "${id}" (${existing} vs ${owner})`,
          code: 'INV-014',
        };
      }
      ownerByResource.set(id, owner);
    }

    const canonicalOwner = ownerByResource.get(resourceId);
    if (!canonicalOwner) {
      return {
        name: 'INV-014: resource ownership is unique and authorized',
        passed: false,
        message: `Resource "${resourceId}" has no registered owner`,
        code: 'INV-014',
      };
    }

    const isOwner = actorAddress === canonicalOwner;
    const isAdmin = Boolean(adminAddress && actorAddress === adminAddress);
    const passed = isOwner || isAdmin;
    return {
      name: 'INV-014: resource ownership is unique and authorized',
      passed,
      message: passed
        ? `Actor ${actorAddress} is authorized (${isOwner ? 'owner' : 'admin'}) for resource "${resourceId}"`
        : `Unauthorized actor ${actorAddress} attempted action on resource "${resourceId}" owned by ${canonicalOwner}`,
      code: 'INV-014',
    };
  },

  /**
   * INV-015 (#704): Holder index uniqueness & strictly positive balances.
   * Single-pass Set check guaranteeing no duplicate addresses and no zero/negative
   * or malformed balances in the indexed holder list.
   * Time: O(H), Space: O(H).
   */
  async noDuplicateOrZeroHolders(
    holders: ReadonlyArray<{ address: string; balance: string }>,
  ): Promise<InvariantResult> {
    const seen = new Set<string>();
    for (const holder of holders) {
      if (!holder.address || typeof holder.address !== 'string') {
        return {
          name: 'INV-015: holder index has unique addresses with positive balances',
          passed: false,
          message: 'Holder index contains an entry with missing address',
          code: 'INV-015',
        };
      }
      if (seen.has(holder.address)) {
        return {
          name: 'INV-015: holder index has unique addresses with positive balances',
          passed: false,
          message: `Duplicate holder address detected in index: ${holder.address}`,
          code: 'INV-015',
        };
      }
      seen.add(holder.address);

      const parsed = parseStrictBigInt(holder.balance, `holder[${holder.address}].balance`);
      if (!parsed.ok || parsed.value <= 0n) {
        return {
          name: 'INV-015: holder index has unique addresses with positive balances',
          passed: false,
          message: parsed.ok
            ? `Holder ${holder.address} has non-positive balance (${holder.balance}) in index`
            : parsed.error,
          code: 'INV-015',
        };
      }
    }

    return {
      name: 'INV-015: holder index has unique addresses with positive balances',
      passed: true,
      message: `All ${holders.length} indexed holder(s) are unique with positive balances`,
      code: 'INV-015',
    };
  },

  /**
   * INV-016 (#704): Escrowed/locked tokens cannot exceed holder balance.
   * Guarantees 0 <= escrowedAmount <= holderBalance (exact BigInt).
   * Time: O(1), Space: O(1).
   */
  async escrowDoesNotExceedHolderBalance(
    holderAddress: string,
    holderBalance: string,
    escrowedAmount: string,
  ): Promise<InvariantResult> {
    const bal = parseStrictBigInt(holderBalance, 'holderBalance');
    const esc = parseStrictBigInt(escrowedAmount, 'escrowedAmount');
    if (!bal.ok || !esc.ok) {
      return {
        name: 'INV-016: escrowed amount does not exceed holder balance',
        passed: false,
        message: !bal.ok ? bal.error : (esc as { ok: false; error: string }).error,
        code: 'INV-016',
      };
    }

    const passed = esc.value >= 0n && bal.value >= 0n && esc.value <= bal.value;
    return {
      name: 'INV-016: escrowed amount does not exceed holder balance',
      passed,
      message: passed
        ? `Holder ${holderAddress} escrowed (${escrowedAmount}) <= balance (${holderBalance})`
        : `Escrow invariant breach for ${holderAddress}: escrowed=${escrowedAmount}, balance=${holderBalance}`,
      code: 'INV-016',
    };
  },
};

/**
 * Access control invariants.
 */
export const accessControlInvariants = {
  /**
   * INV-007: Only an admin (matching STELLAR_PUBLIC_KEY) can mature a bond.
   * A non-admin attempt to mature must be rejected.
   */
  async onlyAdminCanMature(
    actorAddress: string,
    adminAddress: string,
  ): Promise<InvariantResult> {
    const passed = actorAddress === adminAddress;
    return {
      name: 'INV-007: only admin can mature bonds',
      passed,
      message: passed
        ? 'Only admin attempted to mature the bond'
        : `Non-admin address ${actorAddress} attempted to mature a bond: access violation`,
      code: 'INV-007',
    };
  },

  /**
   * INV-008: A KYC-verified investor is the only one eligible to subscribe
   * to a bond. Unverified addresses must be rejected.
   */
  async subscriberIsKycVerified(
    kycStatus: string,
  ): Promise<InvariantResult> {
    const eligibleStatuses = ['verified', 'accredited'];
    const passed = eligibleStatuses.includes(kycStatus);
    return {
      name: 'INV-008: only KYC-verified investors can subscribe',
      passed,
      message: passed
        ? `Subscriber KYC status (${kycStatus}) is eligible`
        : `Subscriber KYC status (${kycStatus}) is not eligible to subscribe: access violation`,
      code: 'INV-008',
    };
  },
};

/**
 * Data integrity invariants.
 */
export const dataIntegrityInvariants = {
  /**
   * INV-009: A bond's createdAt timestamp must be before its maturityDate.
   * A bond cannot be issued after it has already matured.
   */
  async createdAtBeforeMaturityDate(
    createdAt: string,
    maturityDate: number,
  ): Promise<InvariantResult> {
    const created = new Date(createdAt).getTime() / 1000;
    const passed = created < maturityDate;
    return {
      name: 'INV-009: createdAt is before maturityDate',
      passed,
      message: passed
        ? `Bond created at ${createdAt} is before maturity date ${maturityDate}`
        : `Bond created at ${createdAt} is on or after maturity date ${maturityDate}: impossible state`,
      code: 'INV-009',
    };
  },

  /**
   * INV-010: A coupon distribution period index must be within the valid
   * range of the bond's coupon schedule.
   */
  async couponPeriodIsWithinSchedule(
    periodIndex: number,
    couponScheduleLength: number,
  ): Promise<InvariantResult> {
    const passed = periodIndex >= 0 && periodIndex < couponScheduleLength;
    return {
      name: 'INV-010: coupon period index is within schedule bounds',
      passed,
      message: passed
        ? `Coupon period ${periodIndex} is within schedule length ${couponScheduleLength}`
        : `Coupon period ${periodIndex} is out of bounds for schedule length ${couponScheduleLength}`,
      code: 'INV-010',
    };
  },

  /**
   * INV-011: A bond ID must be a positive integer.
   */
  async bondIdIsPositive(bondId: number): Promise<InvariantResult> {
    const passed = bondId > 0;
    return {
      name: 'INV-011: bond ID is a positive integer',
      passed,
      message: passed
        ? `Bond ID ${bondId} is a positive integer`
        : `Bond ID ${bondId} is not a positive integer: impossible state`,
      code: 'INV-011',
    };
  },
};

/**
 * Run all domain invariants and return results.
 */
export async function runAllInvariants(
  checks: InvariantCheck[],
): Promise<InvariantResult[]> {
  const results: InvariantResult[] = [];
  for (const check of checks) {
    try {
      const result = await check();
      results.push(result);
    } catch (error) {
      results.push({
        name: 'Unknown',
        passed: false,
        message: `Invariant check threw an error: ${error instanceof Error ? error.message : String(error)}`,
        code: 'ERR',
      });
    }
  }
  return results;
}

/**
 * Single-pass composite balance & ownership invariant evaluator (#704).
 *
 * Evaluates supply cap (INV-001), bond ID positivity (INV-011), holder
 * uniqueness/positivity (INV-015), address format/SEP-23 StrKey checksum
 * (INV-006 / INV-012), escrow bounds (INV-016), conservation sum (INV-005),
 * and optional resource ownership uniqueness & authorization (INV-014).
 *
 * Complexity:
 *  - Time:  O(H + R) where H = holders.length and R = resourceOwners.length
 *  - Space: O(H + R) for uniqueness sets and structured report output
 */
export async function evaluateBalanceAndOwnershipSuite(
  snapshot: BalanceOwnershipSnapshot,
): Promise<BalanceOwnershipInvariantReport> {
  const results: InvariantResult[] = [];
  const parsedSupply = parseStrictBigInt(snapshot.totalSupply, 'totalSupply');
  const parsedSubscribed = parseStrictBigInt(snapshot.totalSubscribed, 'totalSubscribed');

  results.push(await dataIntegrityInvariants.bondIdIsPositive(snapshot.bondId));

  if (!parsedSupply.ok || !parsedSubscribed.ok || parsedSupply.value < 0n || parsedSubscribed.value < 0n) {
    results.push({
      name: 'INV-001: subscribed <= totalSupply',
      passed: false,
      message: !parsedSupply.ok
        ? parsedSupply.error
        : !parsedSubscribed.ok
          ? parsedSubscribed.error
          : `Supply/subscribed values must be non-negative (totalSupply=${snapshot.totalSupply}, totalSubscribed=${snapshot.totalSubscribed})`,
      code: 'INV-001',
    });
  } else {
    results.push(
      await bondLifecycleInvariants.subscribedDoesNotExceedSupply(
        snapshot.totalSubscribed,
        snapshot.totalSupply,
      ),
    );
  }

  const seenHolders = new Set<string>();
  let computedSum = 0n;
  let duplicateDetected = false;
  let invalidBalanceDetected = false;

  for (const holder of snapshot.holders) {
    if (!holder.address || seenHolders.has(holder.address)) {
      duplicateDetected = true;
      results.push({
        name: 'INV-015: holder index has unique addresses with positive balances',
        passed: false,
        message: !holder.address
          ? 'Holder entry is missing address'
          : `Duplicate holder address detected: ${holder.address}`,
        code: 'INV-015',
      });
    } else {
      seenHolders.add(holder.address);
    }

    const addressCheck = snapshot.strictStrKey
      ? await ownershipInvariants.holderAddressStrKeyIsValid(
          holder.address,
          snapshot.allowContractAddresses === true,
        )
      : await ownershipInvariants.holderAddressIsValid(holder.address);
    if (!addressCheck.passed) {
      results.push(addressCheck);
    }

    const parsedBal = parseStrictBigInt(holder.balance, `holder[${holder.address}].balance`);
    if (!parsedBal.ok || parsedBal.value <= 0n) {
      invalidBalanceDetected = true;
      results.push({
        name: 'INV-004: holder balance must be positive',
        passed: false,
        message: parsedBal.ok
          ? `Holder ${holder.address} has non-positive balance (${holder.balance}) in holder index: impossible state`
          : parsedBal.error,
        code: 'INV-004',
      });
    } else {
      computedSum += parsedBal.value;
    }

    if (holder.escrowed !== undefined) {
      const escrowCheck = await ownershipInvariants.escrowDoesNotExceedHolderBalance(
        holder.address,
        holder.balance,
        holder.escrowed,
      );
      if (!escrowCheck.passed) {
        results.push(escrowCheck);
      }
    }
  }

  if (!duplicateDetected && !invalidBalanceDetected) {
    results.push({
      name: 'INV-015: holder index has unique addresses with positive balances',
      passed: true,
      message: `All ${snapshot.holders.length} indexed holder(s) are unique with positive balances`,
      code: 'INV-015',
    });
  }

  if (parsedSubscribed.ok) {
    const sumPassed = computedSum === parsedSubscribed.value;
    results.push({
      name: 'INV-005: sum of holder balances equals totalSubscribed',
      passed: sumPassed,
      message: sumPassed
        ? `Sum of holder balances (${computedSum}) equals totalSubscribed (${snapshot.totalSubscribed})`
        : `Sum of holder balances (${computedSum}) does not equal totalSubscribed (${snapshot.totalSubscribed}): possible token loss/creation`,
      code: 'INV-005',
    });
  }

  if (snapshot.resourceOwners && snapshot.actorAddress) {
    const resourceId = `bond:${snapshot.bondId}`;
    results.push(
      await ownershipInvariants.ownershipUniqueAndAuthorized(
        snapshot.resourceOwners,
        resourceId,
        snapshot.actorAddress,
        snapshot.adminAddress,
      ),
    );
  }

  const violations = results.filter((r) => !r.passed);
  return {
    ok: violations.length === 0,
    bondId: snapshot.bondId,
    checkedCount: results.length,
    holderCount: snapshot.holders.length,
    computedTotalSubscribed: computedSum.toString(),
    violations,
    results,
  };
}

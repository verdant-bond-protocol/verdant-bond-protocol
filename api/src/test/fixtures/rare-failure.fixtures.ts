import { createHash } from 'crypto';
import { StrKey } from '@stellar/stellar-sdk';
import { stableStringify } from '../../audit/audit.canonical';

export type RareFailureKind = 'timeout' | 'partial_write' | 'retry_exhausted';

export interface RareFailureFixture {
  id: string;
  kind: RareFailureKind;
  attempt: number;
  seed: number;
}

/** Deterministic fixtures for failure paths that are otherwise hard to reproduce. */
export function rareFailureFixtures(seed = 17): RareFailureFixture[] {
  return (['timeout', 'partial_write', 'retry_exhausted'] as const).map((kind, index) => ({
    id: `rare-${seed}-${index + 1}`,
    kind,
    attempt: index + 1,
    seed,
  }));
}

/**
 * Extended Stellar / Soroban and protocol rare-failure taxonomy (#723).
 * Modeled directly on official Stellar Horizon & Soroban RPC failure modes.
 */
export type ExtendedRareFailureKind =
  | RareFailureKind
  | 'tx_bad_seq'
  | 'tx_insufficient_fee'
  | 'soroban_try_again_later'
  | 'soroban_ttl_archived'
  | 'stale_footprint'
  | 'ipfs_pin_quorum_split'
  | 'authorization_revoked_mid_flight'
  | 'clock_skew_expiry'
  | 'double_spend_nonce_collision';

export type RareFailureRecoveryStrategy =
  | 'RESUBMIT_SAME_ENVELOPE'
  | 'REFRESH_SEQUENCE_AND_RESIGN'
  | 'BUMP_FEE_AND_RESIGN'
  | 'RESTORE_FOOTPRINT_AND_RESIMULATE'
  | 'RESIMULATE_AND_RESUBMIT'
  | 'PROBE_CHECKPOINT_BEFORE_RETRY'
  | 'BACKOFF_AND_RETRY'
  | 'REAUTHENTICATE_NO_RETRY'
  | 'FAILOVER_AND_REPIN'
  | 'ESCALATE_TO_OPERATOR';

export type RareFailureErrorCode =
  | 'INVALID_SEED'
  | 'INVALID_COUNT'
  | 'UNKNOWN_KIND'
  | 'UNAUTHORIZED_GENERATOR_ROLE';

export class RareFailureFixtureError extends Error {
  constructor(
    public readonly code: RareFailureErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RareFailureFixtureError';
  }
}

export interface RareFailureRetryPolicy {
  retryable: boolean;
  /** Per Stellar docs: Horizon 504 timeout & Soroban TRY_AGAIN_LATER must resend exact signed envelope. */
  preserveEnvelope: boolean;
  requiresSequenceRefresh: boolean;
  requiresFeeBump: boolean;
  requiresResimulation: boolean;
  requiresReauth: boolean;
  maxAttempts: number;
  backoffMs: number[];
}

export interface RareFailureScenarioFixture {
  id: string;
  kind: ExtendedRareFailureKind;
  seed: number;
  sequenceIndex: number;
  severity: 'degraded' | 'high' | 'critical';
  httpStatus: number;
  stellarCode: string;
  retryPolicy: RareFailureRetryPolicy;
  authorization: {
    actorRole: 'MAINTAINER' | 'ISSUER' | 'INVESTOR' | 'SETTLEMENT_MANAGER' | 'UNAUTHORIZED';
    allowed: boolean;
    requiredPermission: string;
  };
  recovery: {
    strategy: RareFailureRecoveryStrategy;
    rollbackSafe: boolean;
    idempotencyKey: string;
  };
  payload: {
    stellarAddress: string;
    bondId: number;
    amountStroops: string;
    ledgerSequence: number;
    nonce: number;
    ipfsCid: string;
  };
}

export interface RareFailureGeneratorOptions {
  seed?: number;
  count?: number;
  kinds?: ReadonlyArray<ExtendedRareFailureKind>;
  /** Optional caller role guard; when supplied must be MAINTAINER, ADMIN, or CI_TEST_RUNNER. */
  callerRole?: string;
}

export interface RareFailureSuiteResult {
  seed: number;
  count: number;
  digest: string;
  fixtures: RareFailureScenarioFixture[];
  summaryByKind: Record<string, number>;
}

export const ALL_RARE_FAILURE_KINDS: ReadonlyArray<ExtendedRareFailureKind> = [
  'timeout',
  'partial_write',
  'retry_exhausted',
  'tx_bad_seq',
  'tx_insufficient_fee',
  'soroban_try_again_later',
  'soroban_ttl_archived',
  'stale_footprint',
  'ipfs_pin_quorum_split',
  'authorization_revoked_mid_flight',
  'clock_skew_expiry',
  'double_spend_nonce_collision',
];

const VALID_KIND_SET = new Set<string>(ALL_RARE_FAILURE_KINDS);
const ALLOWED_GENERATOR_ROLES = new Set(['MAINTAINER', 'ADMIN', 'CI_TEST_RUNNER']);
const MAX_FIXTURE_COUNT = 10_000;
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** Encodes raw bytes to Base58btc for genuine IPFS CIDv0 multihashes (0x12 0x20 <sha256>). */
function encodeBase58Btc(bytes: Buffer): string {
  let num = BigInt('0x' + bytes.toString('hex'));
  let encoded = '';
  const base = BigInt(58);
  while (num > BigInt(0)) {
    const rem = Number(num % base);
    encoded = BASE58_ALPHABET[rem] + encoded;
    num = num / base;
  }
  for (let i = 0; i < bytes.length && bytes[i] === 0; i++) {
    encoded = '1' + encoded;
  }
  return encoded;
}

interface KindTemplate {
  severity: 'degraded' | 'high' | 'critical';
  httpStatus: number;
  stellarCode: string;
  requiredPermission: string;
  actorRole: RareFailureScenarioFixture['authorization']['actorRole'];
  allowed: boolean;
  retryPolicy: RareFailureRetryPolicy;
  strategy: RareFailureRecoveryStrategy;
  rollbackSafe: boolean;
}

const KIND_TEMPLATES: Record<ExtendedRareFailureKind, KindTemplate> = {
  timeout: {
    severity: 'degraded',
    httpStatus: 504,
    stellarCode: 'HORIZON_504_TIMEOUT',
    requiredPermission: 'bond:distribute-coupon',
    actorRole: 'ISSUER',
    allowed: true,
    retryPolicy: {
      retryable: true,
      preserveEnvelope: true,
      requiresSequenceRefresh: false,
      requiresFeeBump: false,
      requiresResimulation: false,
      requiresReauth: false,
      maxAttempts: 3,
      backoffMs: [500, 1500, 4500],
    },
    strategy: 'RESUBMIT_SAME_ENVELOPE',
    rollbackSafe: true,
  },
  partial_write: {
    severity: 'critical',
    httpStatus: 500,
    stellarCode: 'PARTIAL_OFFCHAIN_COMMIT',
    requiredPermission: 'holder:reconcile',
    actorRole: 'SETTLEMENT_MANAGER',
    allowed: true,
    retryPolicy: {
      retryable: false,
      preserveEnvelope: false,
      requiresSequenceRefresh: false,
      requiresFeeBump: false,
      requiresResimulation: false,
      requiresReauth: false,
      maxAttempts: 1,
      backoffMs: [],
    },
    strategy: 'PROBE_CHECKPOINT_BEFORE_RETRY',
    rollbackSafe: false,
  },
  retry_exhausted: {
    severity: 'high',
    httpStatus: 429,
    stellarCode: 'RATE_LIMIT_429_EXHAUSTED',
    requiredPermission: 'bond:subscribe',
    actorRole: 'INVESTOR',
    allowed: true,
    retryPolicy: {
      retryable: false,
      preserveEnvelope: true,
      requiresSequenceRefresh: false,
      requiresFeeBump: false,
      requiresResimulation: false,
      requiresReauth: false,
      maxAttempts: 0,
      backoffMs: [1000, 2000, 4000, 8000],
    },
    strategy: 'ESCALATE_TO_OPERATOR',
    rollbackSafe: true,
  },
  tx_bad_seq: {
    severity: 'degraded',
    httpStatus: 400,
    stellarCode: 'tx_bad_seq',
    requiredPermission: 'bond:distribute-coupon',
    actorRole: 'ISSUER',
    allowed: true,
    retryPolicy: {
      retryable: true,
      preserveEnvelope: false,
      requiresSequenceRefresh: true,
      requiresFeeBump: false,
      requiresResimulation: false,
      requiresReauth: false,
      maxAttempts: 3,
      backoffMs: [250, 750, 2000],
    },
    strategy: 'REFRESH_SEQUENCE_AND_RESIGN',
    rollbackSafe: true,
  },
  tx_insufficient_fee: {
    severity: 'degraded',
    httpStatus: 400,
    stellarCode: 'tx_insufficient_fee',
    requiredPermission: 'bond:create',
    actorRole: 'ISSUER',
    allowed: true,
    retryPolicy: {
      retryable: true,
      preserveEnvelope: false,
      requiresSequenceRefresh: false,
      requiresFeeBump: true,
      requiresResimulation: false,
      requiresReauth: false,
      maxAttempts: 3,
      backoffMs: [500, 1000, 2000],
    },
    strategy: 'BUMP_FEE_AND_RESIGN',
    rollbackSafe: true,
  },
  soroban_try_again_later: {
    severity: 'degraded',
    httpStatus: 503,
    stellarCode: 'TRY_AGAIN_LATER',
    requiredPermission: 'bond:mature',
    actorRole: 'ISSUER',
    allowed: true,
    retryPolicy: {
      retryable: true,
      preserveEnvelope: true,
      requiresSequenceRefresh: false,
      requiresFeeBump: false,
      requiresResimulation: false,
      requiresReauth: false,
      maxAttempts: 4,
      backoffMs: [1000, 2000, 4000, 5000],
    },
    strategy: 'BACKOFF_AND_RETRY',
    rollbackSafe: true,
  },
  soroban_ttl_archived: {
    severity: 'high',
    httpStatus: 409,
    stellarCode: 'SOROBAN_ENTRY_ARCHIVED',
    requiredPermission: 'credit:claim',
    actorRole: 'INVESTOR',
    allowed: true,
    retryPolicy: {
      retryable: true,
      preserveEnvelope: false,
      requiresSequenceRefresh: false,
      requiresFeeBump: true,
      requiresResimulation: true,
      requiresReauth: false,
      maxAttempts: 2,
      backoffMs: [1000, 3000],
    },
    strategy: 'RESTORE_FOOTPRINT_AND_RESIMULATE',
    rollbackSafe: true,
  },
  stale_footprint: {
    severity: 'degraded',
    httpStatus: 409,
    stellarCode: 'SOROBAN_STALE_FOOTPRINT',
    requiredPermission: 'bond:transfer',
    actorRole: 'INVESTOR',
    allowed: true,
    retryPolicy: {
      retryable: true,
      preserveEnvelope: false,
      requiresSequenceRefresh: false,
      requiresFeeBump: false,
      requiresResimulation: true,
      requiresReauth: false,
      maxAttempts: 3,
      backoffMs: [500, 1000, 2000],
    },
    strategy: 'RESIMULATE_AND_RESUBMIT',
    rollbackSafe: true,
  },
  ipfs_pin_quorum_split: {
    severity: 'high',
    httpStatus: 502,
    stellarCode: 'IPFS_QUORUM_MISMATCH',
    requiredPermission: 'project:approve',
    actorRole: 'ISSUER',
    allowed: true,
    retryPolicy: {
      retryable: true,
      preserveEnvelope: false,
      requiresSequenceRefresh: false,
      requiresFeeBump: false,
      requiresResimulation: false,
      requiresReauth: false,
      maxAttempts: 3,
      backoffMs: [1000, 2500, 5000],
    },
    strategy: 'FAILOVER_AND_REPIN',
    rollbackSafe: true,
  },
  authorization_revoked_mid_flight: {
    severity: 'critical',
    httpStatus: 403,
    stellarCode: 'SESSION_OR_INTENT_REVOKED',
    requiredPermission: '*:*',
    actorRole: 'UNAUTHORIZED',
    allowed: false,
    retryPolicy: {
      retryable: false,
      preserveEnvelope: false,
      requiresSequenceRefresh: false,
      requiresFeeBump: false,
      requiresResimulation: false,
      requiresReauth: true,
      maxAttempts: 0,
      backoffMs: [],
    },
    strategy: 'REAUTHENTICATE_NO_RETRY',
    rollbackSafe: true,
  },
  clock_skew_expiry: {
    severity: 'degraded',
    httpStatus: 408,
    stellarCode: 'LEDGER_TIMEBOUND_EXPIRED',
    requiredPermission: 'bond:subscribe',
    actorRole: 'INVESTOR',
    allowed: true,
    retryPolicy: {
      retryable: true,
      preserveEnvelope: false,
      requiresSequenceRefresh: false,
      requiresFeeBump: false,
      requiresResimulation: true,
      requiresReauth: false,
      maxAttempts: 2,
      backoffMs: [500, 1500],
    },
    strategy: 'RESIMULATE_AND_RESUBMIT',
    rollbackSafe: true,
  },
  double_spend_nonce_collision: {
    severity: 'critical',
    httpStatus: 409,
    stellarCode: 'CONTRACT_NONCE_REPLAY',
    requiredPermission: 'fund:sweep',
    actorRole: 'SETTLEMENT_MANAGER',
    allowed: false,
    retryPolicy: {
      retryable: false,
      preserveEnvelope: false,
      requiresSequenceRefresh: false,
      requiresFeeBump: false,
      requiresResimulation: false,
      requiresReauth: false,
      maxAttempts: 0,
      backoffMs: [],
    },
    strategy: 'PROBE_CHECKPOINT_BEFORE_RETRY',
    rollbackSafe: true,
  },
};

/**
 * Deterministic SplitMix32 PRNG: O(1) time & O(1) space per draw, platform-independent.
 */
function createSplitMix32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x9e3779b9) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };
}

function validateGeneratorOptions(options: RareFailureGeneratorOptions): {
  seed: number;
  count: number;
  kinds: ReadonlyArray<ExtendedRareFailureKind>;
} {
  if (options.callerRole !== undefined) {
    const role = typeof options.callerRole === 'string' ? options.callerRole.trim().toUpperCase() : '';
    if (!ALLOWED_GENERATOR_ROLES.has(role)) {
      throw new RareFailureFixtureError(
        'UNAUTHORIZED_GENERATOR_ROLE',
        `Role "${options.callerRole}" is not authorized to generate chaos/rare-failure fixtures`,
      );
    }
  }

  const seed = options.seed ?? 17;
  if (!Number.isInteger(seed) || !Number.isSafeInteger(seed)) {
    throw new RareFailureFixtureError('INVALID_SEED', `seed must be a safe integer, received: ${String(seed)}`);
  }

  const kinds = options.kinds ?? ALL_RARE_FAILURE_KINDS;
  if (!Array.isArray(kinds) || kinds.length === 0) {
    throw new RareFailureFixtureError('UNKNOWN_KIND', 'kinds must be a non-empty array of supported rare failure kinds');
  }
  for (const kind of kinds) {
    if (!VALID_KIND_SET.has(kind)) {
      throw new RareFailureFixtureError('UNKNOWN_KIND', `Unsupported rare failure kind: ${String(kind)}`);
    }
  }

  const count = options.count ?? kinds.length;
  if (!Number.isInteger(count) || count < 0 || count > MAX_FIXTURE_COUNT) {
    throw new RareFailureFixtureError(
      'INVALID_COUNT',
      `count must be an integer between 0 and ${MAX_FIXTURE_COUNT}, received: ${String(count)}`,
    );
  }

  return { seed, count, kinds };
}

/**
 * O(1) random-access deterministic fixture synthesis for a specific `(seed, sequenceIndex)`.
 * Enables instant single-scenario retry/reproduction without materializing prior fixtures.
 */
export function generateRareFailureAtIndex(
  seed: number,
  sequenceIndex: number,
  kind?: ExtendedRareFailureKind,
): RareFailureScenarioFixture {
  if (!Number.isInteger(seed) || !Number.isSafeInteger(seed)) {
    throw new RareFailureFixtureError('INVALID_SEED', `seed must be a safe integer`);
  }
  if (!Number.isInteger(sequenceIndex) || sequenceIndex < 0) {
    throw new RareFailureFixtureError('INVALID_COUNT', `sequenceIndex must be a non-negative integer`);
  }
  const resolvedKind = kind ?? ALL_RARE_FAILURE_KINDS[sequenceIndex % ALL_RARE_FAILURE_KINDS.length];
  if (!VALID_KIND_SET.has(resolvedKind)) {
    throw new RareFailureFixtureError('UNKNOWN_KIND', `Unsupported rare failure kind: ${String(resolvedKind)}`);
  }

  // Derive an index-specific 32-bit seed so index k is independent of stream length
  const mixedSeed = (Math.imul(seed ^ 0x45d9f3b, 0x27d4eb2d) ^ Math.imul(sequenceIndex + 1, 0x165667b1)) >>> 0;
  const nextUint32 = createSplitMix32(mixedSeed);
  const template = KIND_TEMPLATES[resolvedKind];

  // Synthesize a cryptographically valid Stellar Ed25519 StrKey G-address (CRC16-XModem checksummed)
  const rawPubKey = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) {
    rawPubKey.writeUInt32BE(nextUint32(), i * 4);
  }
  const stellarAddress = StrKey.encodeEd25519PublicKey(rawPubKey);

  // Synthesize a genuine IPFS CIDv0 multihash: 0x12 (sha2-256) + 0x20 (32 bytes) + digest
  const digest = createHash('sha256')
    .update(`verdant-rare-failure:${seed}:${sequenceIndex}:${resolvedKind}`)
    .digest();
  const ipfsCid = encodeBase58Btc(Buffer.concat([Buffer.from([0x12, 0x20]), digest]));

  const bondId = (nextUint32() % 500) + 1;
  const amountStroops = ((BigInt(nextUint32() % 100_000) + BigInt(1)) * BigInt(10_000_000)).toString();
  const ledgerSequence = 50_000_000 + (nextUint32() % 1_000_000);
  const nonce = (nextUint32() % 100_000) + 1;

  return {
    id: `rf-${seed}-${sequenceIndex}-${resolvedKind}`,
    kind: resolvedKind,
    seed,
    sequenceIndex,
    severity: template.severity,
    httpStatus: template.httpStatus,
    stellarCode: template.stellarCode,
    retryPolicy: {
      ...template.retryPolicy,
      backoffMs: [...template.retryPolicy.backoffMs],
    },
    authorization: {
      actorRole: template.actorRole,
      allowed: template.allowed,
      requiredPermission: template.requiredPermission,
    },
    recovery: {
      strategy: template.strategy,
      rollbackSafe: template.rollbackSafe,
      idempotencyKey: `idem-${seed}-${sequenceIndex}-${resolvedKind}`,
    },
    payload: {
      stellarAddress,
      bondId,
      amountStroops,
      ledgerSequence,
      nonce,
      ipfsCid,
    },
  };
}

/**
 * Lazy deterministic stream of rare-failure scenarios (#723).
 * Time: O(1) per yielded item. Space: O(1) auxiliary memory regardless of count.
 */
export function* generateRareFailureStream(
  options: RareFailureGeneratorOptions = {},
): Generator<RareFailureScenarioFixture, void, void> {
  const { seed, count, kinds } = validateGeneratorOptions(options);
  for (let i = 0; i < count; i++) {
    yield generateRareFailureAtIndex(seed, i, kinds[i % kinds.length]);
  }
}

/**
 * Materializes a bounded deterministic rare-failure test suite with canonical SHA-256 digest (#723).
 * Time: O(N). Space: O(N) bounded by MAX_FIXTURE_COUNT.
 */
export function generateRareFailureSuite(
  options: RareFailureGeneratorOptions = {},
): RareFailureSuiteResult {
  const { seed, count, kinds } = validateGeneratorOptions(options);
  const fixtures: RareFailureScenarioFixture[] = [];
  const summaryByKind: Record<string, number> = {};

  for (const fixture of generateRareFailureStream({ seed, count, kinds })) {
    fixtures.push(fixture);
    summaryByKind[fixture.kind] = (summaryByKind[fixture.kind] ?? 0) + 1;
  }

  const digest = createHash('sha256').update(stableStringify(fixtures)).digest('hex');

  return {
    seed,
    count: fixtures.length,
    digest,
    fixtures,
    summaryByKind,
  };
}

/**
 * Verifies deterministic retry/replay equivalence for a given fixture configuration.
 */
export function verifyFixtureReplayDeterminism(
  options: RareFailureGeneratorOptions = {},
): { deterministic: boolean; digest: string; count: number } {
  const first = generateRareFailureSuite(options);
  const second = generateRareFailureSuite(options);
  return {
    deterministic: first.digest === second.digest,
    digest: first.digest,
    count: first.count,
  };
}

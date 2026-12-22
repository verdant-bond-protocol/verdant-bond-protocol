import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { stableStringify } from '../../audit/audit.canonical';

export interface CacheEntry<T> {
  key: string;
  value: T;
  createdAt: number;
  expiresAt: number;
  accessCount: number;
  lastAccessedAt: number;
  metadata?: Record<string, any>;
}

export interface BoundedCacheStats {
  totalEntries: number;
  maxSize: number;
  hitRate: number;
  evictionCount: number;
  expiredCount: number;
  staleDetections: number;
}

export interface CacheInvalidationActor {
  id: string;
  role?: string;
  permissions?: readonly string[];
}

export type CacheInvalidationMode =
  | 'keys'
  | 'prefix'
  | 'pattern'
  | 'tag'
  | 'ledger_expired'
  | 'ledger_before';

export interface BoundedInvalidationRequest {
  mode: CacheInvalidationMode;
  /** Exact keys to invalidate when `mode === 'keys'`. */
  keys?: string[];
  /** Literal key prefix when `mode === 'prefix'`. */
  prefix?: string;
  /** Safe regular expression or pattern string when `mode === 'pattern'`. */
  pattern?: RegExp | string;
  /** Reverse-indexed tag when `mode === 'tag'`. */
  tag?: string;
  /**
   * Current Stellar/Soroban ledger sequence (`latestLedger` from Soroban RPC).
   * Used when `mode === 'ledger_expired'` to evict entries whose
   * `metadata.liveUntilLedgerSeq < currentLedgerSeq` (archived/expired on-chain).
   */
  currentLedgerSeq?: number;
  /**
   * Minimum valid Soroban `lastModifiedLedgerSeq` watermark.
   * Used when `mode === 'ledger_before'` to evict entries captured at an older ledger.
   */
  minValidLedgerSeq?: number;
  /** Strict upper bound on entries evicted per pass (default: 100, capped at maxSize). */
  maxBatchSize?: number;
  /** Optional client idempotency key for safe retries. */
  operationId?: string;
  /** Human-readable operational reason recorded in the audit log. */
  reason?: string;
  /** Preview affected keys without mutating cache state. */
  dryRun?: boolean;
  /** Bounded retry attempts for transient `onInvalidate` propagation errors (0..5). */
  maxRetries?: number;
  /** Optional downstream propagation hook (e.g., distributed replica or Redis pub/sub). */
  onInvalidate?: (keys: string[]) => Promise<void> | void;
}

export interface BoundedInvalidationResult {
  operationId: string;
  mode: CacheInvalidationMode;
  status: 'COMPLETED' | 'DRY_RUN' | 'PARTIAL_PROPAGATION_FAILED';
  invalidatedKeys: string[];
  invalidatedCount: number;
  remainingCount: number;
  completed: boolean;
  dryRun: boolean;
  replayed: boolean;
  snapshotId: string | null;
  attempts: number;
  propagationError?: string;
  timestamp: string;
}

export interface CacheInvalidationRollbackResult {
  snapshotId: string;
  restoredCount: number;
  skippedExpiredCount: number;
  skippedCapacityCount: number;
  restoredKeys: string[];
}

export interface CacheInvalidationAuditEntry {
  operationId: string;
  actorId: string;
  mode: CacheInvalidationMode;
  status: BoundedInvalidationResult['status'] | 'ROLLED_BACK' | 'PROPAGATION_RETRIED';
  invalidatedCount: number;
  snapshotId: string | null;
  reason?: string;
  timestamp: string;
}

export interface CacheInvalidationMetrics {
  totalInvalidations: number;
  totalKeysInvalidated: number;
  failedPropagations: number;
  rollbacksPerformed: number;
  activeRollbackSnapshots: number;
  indexedTags: number;
}

interface RollbackSnapshot<T> {
  snapshotId: string;
  operationId: string;
  createdAt: number;
  entries: CacheEntry<T>[];
}

interface IdempotencyRecord {
  digest: string;
  result: BoundedInvalidationResult;
}

interface FailedPropagationRecord {
  operationId: string;
  keys: string[];
  snapshotId: string | null;
  lastError: string;
  attempts: number;
}

const AUTHORIZED_ROLES = new Set([
  'maintainer',
  'settlement_manager',
  'admin',
]);

const AUTHORIZED_PERMISSIONS = new Set([
  'reconcile_cache',
  'REPAIR_CACHE',
]);

const DEFAULT_MAX_INVALIDATION_BATCH = 100;
const MAX_REGEX_PATTERN_LENGTH = 256;
const MAX_RETRY_ATTEMPTS = 5;
const MAX_ROLLBACK_SNAPSHOTS = 64;
const MAX_IDEMPOTENCY_RECORDS = 256;
const MAX_AUDIT_ENTRIES = 500;
const MAX_FAILED_PROPAGATIONS = 128;
const EXPIRED_HEAD_PROBE_LIMIT = 4;

/** Conservative static detector for catastrophic backtracking regex patterns. */
const UNSAFE_NESTED_QUANTIFIER_RE = /\([^)]*[+*][^)]*\)[+*?{]|\([^)]*\|[^)]*\)[+*]{2,}/;

/**
 * Bounded cache with O(1) LRU eviction, tag/ledger-anchored bounded invalidation,
 * idempotent retries, RBAC authorization, and rollback recovery (#422, #730).
 *
 * Complexity guarantees:
 * - `get`, `set`, `delete`, `refresh`: O(1) amortized via JS Map insertion-order LRU
 *   (O(T) where T is tag count on the entry).
 * - `invalidateByTag`: O(K) where K is keys associated with the tag.
 * - `invalidateBounded`: O(B) space for batch bound B <= maxSize; O(min(K, B)) time
 *   for key/tag scopes and single-pass O(N) time with O(B) space for scan scopes.
 * - All internal structures (cache, rollback snapshots, idempotency cache, audit log,
 *   failed propagation queue) are strictly size-bounded.
 */
@Injectable()
export class BoundedCacheService<T = any> {
  private readonly logger = new Logger(BoundedCacheService.name);
  /** Insertion order reflects recency: oldest (LRU) at head, newest (MRU) at tail. */
  private readonly cache = new Map<string, CacheEntry<T>>();
  /** Reverse index: tag -> Set of live cache keys for O(K) tag invalidation. */
  private readonly tagIndex = new Map<string, Set<string>>();
  /** Bounded rollback snapshots for recovering from erroneous invalidations. */
  private readonly rollbackSnapshots = new Map<string, RollbackSnapshot<T>>();
  /** Bounded idempotency records for safe retry deduplication. */
  private readonly idempotencyCache = new Map<string, IdempotencyRecord>();
  /** Bounded failed downstream propagation queue for explicit retry. */
  private readonly failedPropagations = new Map<string, FailedPropagationRecord>();
  /** Bounded audit trail of authorized invalidations and rollbacks. */
  private readonly invalidationAuditLog: CacheInvalidationAuditEntry[] = [];

  private readonly maxSize: number;
  private readonly defaultTtlMs: number;
  private readonly staleThresholdMs: number;

  private hitCount = 0;
  private missCount = 0;
  private evictionCount = 0;
  private expiredCount = 0;
  private staleDetections = 0;
  private accessSequence = 0;
  private totalInvalidations = 0;
  private totalKeysInvalidated = 0;
  private failedPropagationCount = 0;
  private rollbacksPerformed = 0;

  constructor(
    @Optional() maxSize: number = 1000,
    @Optional() defaultTtlMs: number = 5 * 60 * 1000, // 5 minutes
    @Optional() staleThresholdMs: number = 60 * 1000, // 1 minute
  ) {
    if (!Number.isInteger(maxSize) || maxSize < 1) throw new RangeError('maxSize must be a positive integer');
    if (!Number.isFinite(defaultTtlMs) || defaultTtlMs < 0) throw new RangeError('defaultTtlMs must be non-negative');
    if (!Number.isFinite(staleThresholdMs) || staleThresholdMs < 0) throw new RangeError('staleThresholdMs must be non-negative');
    this.maxSize = maxSize;
    this.defaultTtlMs = defaultTtlMs;
    this.staleThresholdMs = staleThresholdMs;
  }

  /**
   * Set a value in cache with optional custom TTL and metadata.
   * Metadata may include `tags: string[]`, `ledgerSeq: number` (Soroban
   * `lastModifiedLedgerSeq`), and `liveUntilLedgerSeq: number` (Soroban TTL).
   *
   * Time: O(T) amortized (O(1) when untagged), Space: O(1) incremental.
   */
  set(key: string, value: T, ttlMs: number = this.defaultTtlMs, metadata?: Record<string, any>): void {
    if (typeof key !== 'string' || key.length === 0) {
      throw new RangeError('Cache key must be a non-empty string');
    }
    if (!Number.isFinite(ttlMs) || ttlMs < 0) {
      throw new RangeError('ttlMs must be a non-negative finite number');
    }

    const now = Date.now();

    if (this.cache.has(key)) {
      // Remove existing key first so re-insertion promotes it to MRU tail in O(1)
      this.removeKeyInternal(key);
    } else if (this.cache.size >= this.maxSize) {
      // Probe a bounded number of LRU head entries for expiration before LRU eviction (O(1))
      this.pruneExpiredHeadBounded(now, EXPIRED_HEAD_PROBE_LIMIT);
      if (this.cache.size >= this.maxSize) {
        this.evictLRU();
      }
    }

    const entry: CacheEntry<T> = {
      key,
      value,
      createdAt: now,
      expiresAt: now + ttlMs,
      accessCount: 0,
      lastAccessedAt: ++this.accessSequence,
      metadata,
    };

    this.cache.set(key, entry);
    this.indexEntryTags(key, metadata);
    this.logger.debug(`Cache SET: ${key} (TTL: ${ttlMs}ms, Size: ${this.cache.size}/${this.maxSize})`);
  }

  /**
   * Get a value from cache, returns null if expired or missing.
   * Promotes accessed key to MRU tail in O(1).
   */
  get(key: string): T | null {
    const entry = this.cache.get(key);

    if (!entry) {
      this.missCount++;
      return null;
    }

    const now = Date.now();

    // Check if expired
    if (now > entry.expiresAt) {
      this.removeKeyInternal(key);
      this.expiredCount++;
      this.missCount++;
      this.logger.debug(`Cache MISS (expired): ${key}`);
      return null;
    }

    // Update access tracking and promote to MRU tail in O(1)
    entry.accessCount++;
    entry.lastAccessedAt = ++this.accessSequence;
    this.cache.delete(key);
    this.cache.set(key, entry);
    this.hitCount++;

    // Check if stale
    if (now - entry.createdAt >= this.staleThresholdMs) {
      this.staleDetections++;
      this.logger.warn(`Cache STALE: ${key} (age: ${now - entry.createdAt}ms)`);
    }

    return entry.value;
  }

  /**
   * Get entry with metadata (for inspecting age/staleness).
   */
  getEntry(key: string): CacheEntry<T> | null {
    return this.cache.get(key) ?? null;
  }

  /**
   * Check if key exists and is not expired.
   */
  has(key: string): boolean {
    const entry = this.cache.get(key);
    if (!entry) return false;

    const now = Date.now();
    if (now > entry.expiresAt) {
      this.removeKeyInternal(key);
      this.expiredCount++;
      return false;
    }

    return true;
  }

  /**
   * Delete a specific key in O(T) (O(1) when untagged).
   */
  delete(key: string): boolean {
    return this.removeKeyInternal(key);
  }

  /**
   * Invalidate all keys matching a pattern (regex), resetting lastIndex safely.
   */
  invalidatePattern(pattern: RegExp): number {
    this.assertSafeRegex(pattern);
    const keysToDelete: string[] = [];

    for (const key of this.cache.keys()) {
      pattern.lastIndex = 0;
      if (pattern.test(key)) {
        keysToDelete.push(key);
      }
    }

    let count = 0;
    for (const key of keysToDelete) {
      if (this.removeKeyInternal(key)) {
        count++;
      }
    }
    pattern.lastIndex = 0;

    if (count > 0) {
      this.totalInvalidations++;
      this.totalKeysInvalidated += count;
    }

    this.logger.log(`Cache INVALIDATE: ${count} entries matching pattern ${pattern}`);
    return count;
  }

  /**
   * Invalidate keys by literal prefix without regex compilation (ReDoS-safe).
   * Time: O(N), Space: O(K) where K is matching keys.
   */
  invalidatePrefix(prefix: string): number {
    if (typeof prefix !== 'string' || prefix.length === 0) {
      return 0;
    }

    const keysToDelete: string[] = [];
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) {
        keysToDelete.push(key);
      }
    }

    let count = 0;
    for (const key of keysToDelete) {
      if (this.removeKeyInternal(key)) {
        count++;
      }
    }

    if (count > 0) {
      this.totalInvalidations++;
      this.totalKeysInvalidated += count;
    }

    this.logger.log(`Cache INVALIDATE prefix "${prefix}": ${count} entries removed`);
    return count;
  }

  /**
   * Invalidate all keys associated with a reverse-indexed tag in O(K) time.
   */
  invalidateByTag(tag: string): number {
    if (typeof tag !== 'string' || tag.length === 0) {
      return 0;
    }
    const taggedKeys = this.tagIndex.get(tag);
    if (!taggedKeys || taggedKeys.size === 0) {
      return 0;
    }

    const keysSnapshot = Array.from(taggedKeys);
    let count = 0;
    for (const key of keysSnapshot) {
      if (this.removeKeyInternal(key)) {
        count++;
      }
    }

    if (count > 0) {
      this.totalInvalidations++;
      this.totalKeysInvalidated += count;
    }
    return count;
  }

  /**
   * Authorized, bounded, idempotent cache invalidation with optional Stellar
   * ledger-sequence anchoring, retryable propagation, and rollback snapshots (#730).
   */
  async invalidateBounded(
    request: BoundedInvalidationRequest,
    actor: CacheInvalidationActor,
  ): Promise<BoundedInvalidationResult> {
    this.assertAuthorizedActor(actor);

    const maxBatchSize = this.validateInvalidationRequest(request);
    const operationId = request.operationId?.trim() || randomUUID();
    const requestDigest = this.computeRequestDigest(request, maxBatchSize);

    // Idempotency check (safe retry path)
    if (request.operationId) {
      const existing = this.idempotencyCache.get(operationId);
      if (existing) {
        if (existing.digest !== requestDigest) {
          throw new ConflictException(
            `Invalidation operationId "${operationId}" was already used with different parameters`,
          );
        }
        return {
          ...existing.result,
          invalidatedKeys: [...existing.result.invalidatedKeys],
          replayed: true,
        };
      }
    }

    const { batchKeys, remainingCount } = this.selectBoundedCandidates(request, maxBatchSize);
    const timestamp = new Date().toISOString();

    if (request.dryRun) {
      const dryRunResult: BoundedInvalidationResult = {
        operationId,
        mode: request.mode,
        status: 'DRY_RUN',
        invalidatedKeys: batchKeys,
        invalidatedCount: batchKeys.length,
        remainingCount,
        completed: remainingCount === 0,
        dryRun: true,
        replayed: false,
        snapshotId: null,
        attempts: 0,
        timestamp,
      };
      this.recordIdempotency(operationId, requestDigest, dryRunResult, Boolean(request.operationId));
      this.recordAudit({
        operationId,
        actorId: actor.id,
        mode: request.mode,
        status: 'DRY_RUN',
        invalidatedCount: batchKeys.length,
        snapshotId: null,
        reason: request.reason,
        timestamp,
      });
      return dryRunResult;
    }

    // Capture bounded rollback snapshot before evicting entries
    const snapshotEntries: CacheEntry<T>[] = [];
    const evictedKeys: string[] = [];
    for (const key of batchKeys) {
      const entry = this.cache.get(key);
      if (entry && this.removeKeyInternal(key)) {
        snapshotEntries.push({
          ...entry,
          metadata: entry.metadata ? { ...entry.metadata } : undefined,
        });
        evictedKeys.push(key);
      }
    }

    let snapshotId: string | null = null;
    if (snapshotEntries.length > 0) {
      snapshotId = `snap_${randomUUID()}`;
      this.storeRollbackSnapshot({
        snapshotId,
        operationId,
        createdAt: Date.now(),
        entries: snapshotEntries,
      });
      this.totalInvalidations++;
      this.totalKeysInvalidated += evictedKeys.length;
    }

    // Propagate downstream with bounded retries if hook provided
    let attempts = 0;
    let propagationError: string | undefined;
    if (request.onInvalidate && evictedKeys.length > 0) {
      const maxRetries = request.maxRetries ?? 0;
      const totalAttempts = 1 + maxRetries;
      for (let attempt = 1; attempt <= totalAttempts; attempt++) {
        attempts = attempt;
        try {
          await request.onInvalidate([...evictedKeys]);
          propagationError = undefined;
          break;
        } catch (err) {
          propagationError = err instanceof Error ? err.message : String(err);
        }
      }
    }

    const status: BoundedInvalidationResult['status'] = propagationError
      ? 'PARTIAL_PROPAGATION_FAILED'
      : 'COMPLETED';

    if (propagationError) {
      this.failedPropagationCount++;
      this.storeFailedPropagation({
        operationId,
        keys: [...evictedKeys],
        snapshotId,
        lastError: propagationError,
        attempts,
      });
      this.logger.warn(
        `Cache invalidation ${operationId} evicted ${evictedKeys.length} local keys but downstream propagation failed after ${attempts} attempt(s): ${propagationError}`,
      );
    }

    const result: BoundedInvalidationResult = {
      operationId,
      mode: request.mode,
      status,
      invalidatedKeys: evictedKeys,
      invalidatedCount: evictedKeys.length,
      remainingCount,
      completed: remainingCount === 0,
      dryRun: false,
      replayed: false,
      snapshotId,
      attempts,
      ...(propagationError ? { propagationError } : {}),
      timestamp,
    };

    this.recordIdempotency(operationId, requestDigest, result, Boolean(request.operationId));
    this.recordAudit({
      operationId,
      actorId: actor.id,
      mode: request.mode,
      status,
      invalidatedCount: evictedKeys.length,
      snapshotId,
      reason: request.reason,
      timestamp,
    });

    return result;
  }

  /**
   * Retry a failed downstream invalidation propagation without re-evicting keys.
   * Requires authorized operator privileges.
   */
  async retryInvalidationPropagation(
    operationId: string,
    actor: CacheInvalidationActor,
    onInvalidate: (keys: string[]) => Promise<void> | void,
    maxRetries: number = 2,
  ): Promise<{ operationId: string; status: 'COMPLETED' | 'FAILED'; attempts: number; error?: string }> {
    this.assertAuthorizedActor(actor);

    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > MAX_RETRY_ATTEMPTS) {
      throw new BadRequestException(`maxRetries must be an integer between 0 and ${MAX_RETRY_ATTEMPTS}`);
    }

    const record = this.failedPropagations.get(operationId);
    if (!record) {
      throw new BadRequestException(`No failed propagation found for operationId "${operationId}"`);
    }

    let attempts = 0;
    let lastError: string | undefined;
    for (let attempt = 1; attempt <= 1 + maxRetries; attempt++) {
      attempts = attempt;
      try {
        await onInvalidate([...record.keys]);
        lastError = undefined;
        break;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    if (lastError) {
      record.lastError = lastError;
      record.attempts += attempts;
      return { operationId, status: 'FAILED', attempts, error: lastError };
    }

    this.failedPropagations.delete(operationId);
    const idemp = this.idempotencyCache.get(operationId);
    if (idemp) {
      idemp.result = {
        ...idemp.result,
        status: 'COMPLETED',
        propagationError: undefined,
        attempts: idemp.result.attempts + attempts,
      };
    }

    this.recordAudit({
      operationId,
      actorId: actor.id,
      mode: idemp?.result.mode ?? 'keys',
      status: 'PROPAGATION_RETRIED',
      invalidatedCount: record.keys.length,
      snapshotId: record.snapshotId,
      reason: 'Downstream propagation retry succeeded',
      timestamp: new Date().toISOString(),
    });

    return { operationId, status: 'COMPLETED', attempts };
  }

  /**
   * Restore unexpired entries captured in a bounded invalidation rollback snapshot.
   * Time: O(K) where K is snapshot entries, bounded by maxBatchSize.
   */
  rollbackInvalidation(
    snapshotId: string,
    actor: CacheInvalidationActor,
    reason?: string,
  ): CacheInvalidationRollbackResult {
    this.assertAuthorizedActor(actor);

    const snapshot = this.rollbackSnapshots.get(snapshotId);
    if (!snapshot) {
      throw new BadRequestException(`Rollback snapshot "${snapshotId}" not found or already consumed`);
    }

    const now = Date.now();
    const restoredKeys: string[] = [];
    let skippedExpiredCount = 0;
    let skippedCapacityCount = 0;

    for (const entry of snapshot.entries) {
      if (now > entry.expiresAt) {
        skippedExpiredCount++;
        continue;
      }
      if (!this.cache.has(entry.key) && this.cache.size >= this.maxSize) {
        skippedCapacityCount++;
        continue;
      }
      const remainingTtl = Math.max(0, entry.expiresAt - now);
      this.set(entry.key, entry.value, remainingTtl, entry.metadata);
      restoredKeys.push(entry.key);
    }

    this.rollbackSnapshots.delete(snapshotId);
    this.rollbacksPerformed++;

    this.recordAudit({
      operationId: snapshot.operationId,
      actorId: actor.id,
      mode: 'keys',
      status: 'ROLLED_BACK',
      invalidatedCount: restoredKeys.length,
      snapshotId,
      reason: reason ?? 'Manual invalidation rollback',
      timestamp: new Date().toISOString(),
    });

    return {
      snapshotId,
      restoredCount: restoredKeys.length,
      skippedExpiredCount,
      skippedCapacityCount,
      restoredKeys,
    };
  }

  /**
   * Read-only bounded invalidation metrics in O(1).
   */
  getInvalidationMetrics(): CacheInvalidationMetrics {
    return {
      totalInvalidations: this.totalInvalidations,
      totalKeysInvalidated: this.totalKeysInvalidated,
      failedPropagations: this.failedPropagationCount,
      rollbacksPerformed: this.rollbacksPerformed,
      activeRollbackSnapshots: this.rollbackSnapshots.size,
      indexedTags: this.tagIndex.size,
    };
  }

  /**
   * Read-only slice of the bounded invalidation audit log.
   */
  getInvalidationAuditLog(limit: number = 100): CacheInvalidationAuditEntry[] {
    const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 100;
    return this.invalidationAuditLog
      .slice(Math.max(0, this.invalidationAuditLog.length - safeLimit))
      .map((entry) => ({ ...entry }));
  }

  /**
   * Clear all entries and reset secondary tag index.
   */
  clear(): void {
    const size = this.cache.size;
    this.cache.clear();
    this.tagIndex.clear();
    this.logger.log(`Cache CLEAR: ${size} entries removed`);
  }

  /**
   * Clean all expired entries (used on explicit stats read).
   */
  private cleanExpired(): number {
    const now = Date.now();
    const keysToDelete: string[] = [];

    for (const [key, entry] of this.cache) {
      if (now > entry.expiresAt) {
        keysToDelete.push(key);
      }
    }

    for (const key of keysToDelete) {
      this.removeKeyInternal(key);
      this.expiredCount++;
    }

    return keysToDelete.length;
  }

  /**
   * Probe up to `limit` LRU-head entries for expiration in O(1) bounded time.
   */
  private pruneExpiredHeadBounded(now: number, limit: number): number {
    const expiredKeys: string[] = [];
    let inspected = 0;

    for (const [key, entry] of this.cache) {
      if (inspected >= limit) break;
      inspected++;
      if (now > entry.expiresAt) {
        expiredKeys.push(key);
      }
    }

    for (const key of expiredKeys) {
      this.removeKeyInternal(key);
      this.expiredCount++;
    }

    return expiredKeys.length;
  }

  /**
   * Evict least recently used entry in O(1) time via Map insertion order.
   */
  private evictLRU(): void {
    const oldestKey = this.cache.keys().next().value;
    if (oldestKey !== undefined) {
      this.removeKeyInternal(oldestKey);
      this.evictionCount++;
      this.logger.debug(`Cache LRU EVICTION: ${oldestKey}`);
    }
  }

  private removeKeyInternal(key: string): boolean {
    const entry = this.cache.get(key);
    if (!entry) return false;
    this.cache.delete(key);
    this.deindexEntryTags(key, entry.metadata);
    return true;
  }

  private indexEntryTags(key: string, metadata?: Record<string, any>): void {
    const tags = metadata?.tags;
    if (!Array.isArray(tags)) return;
    for (const tag of tags) {
      if (typeof tag !== 'string' || tag.length === 0) continue;
      let set = this.tagIndex.get(tag);
      if (!set) {
        set = new Set<string>();
        this.tagIndex.set(tag, set);
      }
      set.add(key);
    }
  }

  private deindexEntryTags(key: string, metadata?: Record<string, any>): void {
    const tags = metadata?.tags;
    if (!Array.isArray(tags)) return;
    for (const tag of tags) {
      if (typeof tag !== 'string') continue;
      const set = this.tagIndex.get(tag);
      if (!set) continue;
      set.delete(key);
      if (set.size === 0) {
        this.tagIndex.delete(tag);
      }
    }
  }

  private assertAuthorizedActor(actor: CacheInvalidationActor | undefined): void {
    if (!actor || typeof actor.id !== 'string' || actor.id.trim().length === 0) {
      throw new ForbiddenException('Authenticated operator identity is required for cache invalidation');
    }
    const roleAllowed =
      typeof actor.role === 'string' && AUTHORIZED_ROLES.has(actor.role.toLowerCase());
    const permAllowed =
      Array.isArray(actor.permissions) &&
      actor.permissions.some((p) => typeof p === 'string' && AUTHORIZED_PERMISSIONS.has(p));

    if (!roleAllowed && !permAllowed) {
      throw new ForbiddenException(
        `Actor "${actor.id}" is not authorized to perform bounded cache invalidation`,
      );
    }
  }

  private validateInvalidationRequest(request: BoundedInvalidationRequest): number {
    if (!request || typeof request !== 'object') {
      throw new BadRequestException('Invalidation request is required');
    }

    const maxBatchSize = request.maxBatchSize ?? Math.min(DEFAULT_MAX_INVALIDATION_BATCH, this.maxSize);
    if (!Number.isInteger(maxBatchSize) || maxBatchSize < 1 || maxBatchSize > this.maxSize) {
      throw new BadRequestException(
        `maxBatchSize must be an integer between 1 and cache maxSize (${this.maxSize})`,
      );
    }

    if (request.maxRetries !== undefined) {
      if (!Number.isInteger(request.maxRetries) || request.maxRetries < 0 || request.maxRetries > MAX_RETRY_ATTEMPTS) {
        throw new BadRequestException(`maxRetries must be an integer between 0 and ${MAX_RETRY_ATTEMPTS}`);
      }
    }

    switch (request.mode) {
      case 'keys':
        if (!Array.isArray(request.keys) || request.keys.length === 0) {
          throw new BadRequestException('keys mode requires a non-empty keys array');
        }
        if (request.keys.some((k) => typeof k !== 'string' || k.length === 0)) {
          throw new BadRequestException('All invalidation keys must be non-empty strings');
        }
        break;
      case 'prefix':
        if (typeof request.prefix !== 'string' || request.prefix.length === 0) {
          throw new BadRequestException('prefix mode requires a non-empty prefix string');
        }
        break;
      case 'pattern':
        this.compileSafeRegex(request.pattern);
        break;
      case 'tag':
        if (typeof request.tag !== 'string' || request.tag.length === 0) {
          throw new BadRequestException('tag mode requires a non-empty tag string');
        }
        break;
      case 'ledger_expired':
        if (!Number.isInteger(request.currentLedgerSeq) || (request.currentLedgerSeq as number) < 0) {
          throw new BadRequestException('ledger_expired mode requires a non-negative integer currentLedgerSeq');
        }
        break;
      case 'ledger_before':
        if (!Number.isInteger(request.minValidLedgerSeq) || (request.minValidLedgerSeq as number) < 0) {
          throw new BadRequestException('ledger_before mode requires a non-negative integer minValidLedgerSeq');
        }
        break;
      default:
        throw new BadRequestException(`Unsupported invalidation mode: ${String((request as any).mode)}`);
    }

    return maxBatchSize;
  }

  private selectBoundedCandidates(
    request: BoundedInvalidationRequest,
    maxBatchSize: number,
  ): { batchKeys: string[]; remainingCount: number } {
    const batchKeys: string[] = [];
    let remainingCount = 0;

    const collect = (key: string): void => {
      if (batchKeys.length < maxBatchSize) {
        batchKeys.push(key);
      } else {
        remainingCount++;
      }
    };

    switch (request.mode) {
      case 'keys': {
        const seen = new Set<string>();
        for (const key of request.keys!) {
          if (seen.has(key)) continue;
          seen.add(key);
          if (this.cache.has(key)) {
            collect(key);
          }
        }
        break;
      }
      case 'tag': {
        const tagged = this.tagIndex.get(request.tag!);
        if (tagged) {
          for (const key of tagged) {
            if (this.cache.has(key)) {
              collect(key);
            }
          }
        }
        break;
      }
      case 'prefix': {
        const prefix = request.prefix!;
        for (const key of this.cache.keys()) {
          if (key.startsWith(prefix)) {
            collect(key);
          }
        }
        break;
      }
      case 'pattern': {
        const regex = this.compileSafeRegex(request.pattern);
        for (const key of this.cache.keys()) {
          regex.lastIndex = 0;
          if (regex.test(key)) {
            collect(key);
          }
        }
        regex.lastIndex = 0;
        break;
      }
      case 'ledger_expired': {
        const currentLedger = request.currentLedgerSeq!;
        for (const [key, entry] of this.cache) {
          const liveUntil = entry.metadata?.liveUntilLedgerSeq;
          if (typeof liveUntil === 'number' && Number.isFinite(liveUntil) && liveUntil < currentLedger) {
            collect(key);
          }
        }
        break;
      }
      case 'ledger_before': {
        const minLedger = request.minValidLedgerSeq!;
        for (const [key, entry] of this.cache) {
          const ledgerSeq = entry.metadata?.ledgerSeq;
          if (typeof ledgerSeq === 'number' && Number.isFinite(ledgerSeq) && ledgerSeq < minLedger) {
            collect(key);
          }
        }
        break;
      }
    }

    return { batchKeys, remainingCount };
  }

  private compileSafeRegex(pattern: RegExp | string | undefined): RegExp {
    if (pattern instanceof RegExp) {
      this.assertSafeRegex(pattern);
      return pattern;
    }
    if (typeof pattern !== 'string' || pattern.length === 0) {
      throw new BadRequestException('pattern mode requires a non-empty RegExp or pattern string');
    }
    if (pattern.length > MAX_REGEX_PATTERN_LENGTH) {
      throw new BadRequestException(`Regex pattern exceeds maximum length of ${MAX_REGEX_PATTERN_LENGTH}`);
    }
    if (UNSAFE_NESTED_QUANTIFIER_RE.test(pattern)) {
      throw new BadRequestException('Regex pattern rejected due to unsafe nested quantifiers');
    }
    try {
      return new RegExp(pattern);
    } catch {
      throw new BadRequestException('Invalid regular expression syntax');
    }
  }

  private assertSafeRegex(pattern: RegExp): void {
    if (pattern.source.length > MAX_REGEX_PATTERN_LENGTH) {
      throw new BadRequestException(`Regex pattern exceeds maximum length of ${MAX_REGEX_PATTERN_LENGTH}`);
    }
    if (UNSAFE_NESTED_QUANTIFIER_RE.test(pattern.source)) {
      throw new BadRequestException('Regex pattern rejected due to unsafe nested quantifiers');
    }
  }

  private computeRequestDigest(request: BoundedInvalidationRequest, maxBatchSize: number): string {
    const normalized = {
      mode: request.mode,
      keys: request.keys ? [...request.keys].sort() : undefined,
      prefix: request.prefix,
      pattern: request.pattern instanceof RegExp ? `${request.pattern.source}/${request.pattern.flags}` : request.pattern,
      tag: request.tag,
      currentLedgerSeq: request.currentLedgerSeq,
      minValidLedgerSeq: request.minValidLedgerSeq,
      maxBatchSize,
      dryRun: Boolean(request.dryRun),
    };
    return createHash('sha256').update(stableStringify(normalized)).digest('hex');
  }

  private storeRollbackSnapshot(snapshot: RollbackSnapshot<T>): void {
    if (this.rollbackSnapshots.size >= MAX_ROLLBACK_SNAPSHOTS) {
      const oldestId = this.rollbackSnapshots.keys().next().value;
      if (oldestId !== undefined) this.rollbackSnapshots.delete(oldestId);
    }
    this.rollbackSnapshots.set(snapshot.snapshotId, snapshot);
  }

  private recordIdempotency(
    operationId: string,
    digest: string,
    result: BoundedInvalidationResult,
    persist: boolean,
  ): void {
    if (!persist) return;
    if (this.idempotencyCache.size >= MAX_IDEMPOTENCY_RECORDS && !this.idempotencyCache.has(operationId)) {
      const oldestKey = this.idempotencyCache.keys().next().value;
      if (oldestKey !== undefined) this.idempotencyCache.delete(oldestKey);
    }
    this.idempotencyCache.set(operationId, {
      digest,
      result: { ...result, invalidatedKeys: [...result.invalidatedKeys] },
    });
  }

  private storeFailedPropagation(record: FailedPropagationRecord): void {
    if (this.failedPropagations.size >= MAX_FAILED_PROPAGATIONS && !this.failedPropagations.has(record.operationId)) {
      const oldestKey = this.failedPropagations.keys().next().value;
      if (oldestKey !== undefined) this.failedPropagations.delete(oldestKey);
    }
    this.failedPropagations.set(record.operationId, record);
  }

  private recordAudit(entry: CacheInvalidationAuditEntry): void {
    if (this.invalidationAuditLog.length >= MAX_AUDIT_ENTRIES) {
      this.invalidationAuditLog.shift();
    }
    this.invalidationAuditLog.push(entry);
  }

  /**
   * Get cache statistics.
   */
  getStats(): BoundedCacheStats {
    this.cleanExpired();
    const total = this.hitCount + this.missCount;

    return {
      totalEntries: this.cache.size,
      maxSize: this.maxSize,
      hitRate: total > 0 ? (this.hitCount / total) * 100 : 0,
      evictionCount: this.evictionCount,
      expiredCount: this.expiredCount,
      staleDetections: this.staleDetections,
    };
  }

  /**
   * Get all cache keys.
   */
  keys(): string[] {
    return Array.from(this.cache.keys());
  }

  /**
   * Get cache size.
   */
  size(): number {
    return this.cache.size;
  }

  /**
   * Get stale entries (older than staleThreshold).
   */
  getStaleEntries(): CacheEntry<T>[] {
    const now = Date.now();
    const stale: CacheEntry<T>[] = [];

    for (const entry of this.cache.values()) {
      if (now - entry.createdAt > this.staleThresholdMs && now <= entry.expiresAt) {
        stale.push(entry);
      }
    }

    return stale;
  }

  /**
   * Refresh entry TTL without changing value.
   * Rejects expired entries and promotes refreshed key to MRU tail in O(1).
   */
  refresh(key: string, newTtlMs: number = this.defaultTtlMs): boolean {
    if (!Number.isFinite(newTtlMs) || newTtlMs < 0) {
      throw new RangeError('newTtlMs must be a non-negative finite number');
    }
    const entry = this.cache.get(key);
    if (!entry) return false;

    const now = Date.now();
    if (now > entry.expiresAt) {
      this.removeKeyInternal(key);
      this.expiredCount++;
      return false;
    }

    entry.expiresAt = now + newTtlMs;
    entry.lastAccessedAt = ++this.accessSequence;
    this.cache.delete(key);
    this.cache.set(key, entry);
    return true;
  }
}

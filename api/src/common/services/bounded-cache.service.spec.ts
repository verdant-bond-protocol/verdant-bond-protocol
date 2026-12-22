import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BoundedCacheService, CacheInvalidationActor } from './bounded-cache.service';

describe('BoundedCacheService', () => {
  let cache: BoundedCacheService<any>;

  beforeEach(() => {
    cache = new BoundedCacheService(10, 5000, 1000);
  });

  it('rejects unbounded cache configuration', () => {
    expect(() => new BoundedCacheService(0)).toThrow('maxSize must be a positive integer');
    expect(() => new BoundedCacheService(1, -1)).toThrow('defaultTtlMs must be non-negative');
  });

  it('handles global regular expressions without skipping invalidations', () => {
    cache.set('bond:1', 1);
    cache.set('bond:2', 2);
    expect(cache.invalidatePattern(/^bond:/g)).toBe(2);
  });

  describe('Basic Operations', () => {
    it('should set and get values', () => {
      cache.set('key1', { value: 'test' });
      expect(cache.get('key1')).toEqual({ value: 'test' });
    });

    it('should return null for missing keys', () => {
      expect(cache.get('nonexistent')).toBeNull();
    });

    it('should track cache hits and misses', () => {
      cache.set('key1', { value: 'test' });
      cache.get('key1');
      cache.get('nonexistent');

      const stats = cache.getStats();
      expect(stats.hitRate).toBeGreaterThan(0);
    });

    it('should delete keys', () => {
      cache.set('key1', { value: 'test' });
      expect(cache.has('key1')).toBe(true);

      cache.delete('key1');
      expect(cache.has('key1')).toBe(false);
    });
  });

  describe('Expiration', () => {
    it('should expire entries after TTL', async () => {
      cache.set('key1', { value: 'test' }, 100); // 100ms TTL
      expect(cache.get('key1')).toEqual({ value: 'test' });

      await new Promise((r) => setTimeout(r, 150));
      expect(cache.get('key1')).toBeNull();
    });

    it('should track expired entries', async () => {
      cache.set('key1', { value: 'test' }, 50);
      cache.set('key2', { value: 'test' }, 50);

      await new Promise((r) => setTimeout(r, 100));

      cache.get('key1');
      cache.get('key2');

      const stats = cache.getStats();
      expect(stats.expiredCount).toBe(2);
    });
  });

  describe('Bounded Size & Eviction', () => {
    it('should evict LRU entry when at capacity', () => {
      const smallCache = new BoundedCacheService(3, 5000);

      smallCache.set('key1', { value: 'a' });
      smallCache.set('key2', { value: 'b' });
      smallCache.set('key3', { value: 'c' });

      // Access key1 and key2 to make key3 LRU
      smallCache.get('key1');
      smallCache.get('key2');

      // Add new entry, should evict key3
      smallCache.set('key4', { value: 'd' });

      expect(smallCache.has('key1')).toBe(true);
      expect(smallCache.has('key2')).toBe(true);
      expect(smallCache.has('key3')).toBe(false);
      expect(smallCache.has('key4')).toBe(true);
    });

    it('should report eviction count', () => {
      const smallCache = new BoundedCacheService(2, 5000);

      smallCache.set('key1', { value: 'a' });
      smallCache.set('key2', { value: 'b' });
      smallCache.get('key1');
      smallCache.set('key3', { value: 'c' }); // Evicts key2

      const stats = smallCache.getStats();
      expect(stats.evictionCount).toBeGreaterThan(0);
    });
  });

  describe('Invalidation', () => {
    it('should invalidate by prefix', () => {
      cache.set('user:1:data', { value: 'a' });
      cache.set('user:1:cache', { value: 'b' });
      cache.set('user:2:data', { value: 'c' });

      const removed = cache.invalidatePrefix('user:1:');
      expect(removed).toBe(2);
      expect(cache.has('user:1:data')).toBe(false);
      expect(cache.has('user:1:cache')).toBe(false);
      expect(cache.has('user:2:data')).toBe(true);
    });

    it('should invalidate by pattern', () => {
      cache.set('bond:1:issuer', { value: 'a' });
      cache.set('bond:1:holders', { value: 'b' });
      cache.set('bond:2:issuer', { value: 'c' });

      const removed = cache.invalidatePattern(/^bond:1:/);
      expect(removed).toBe(2);
    });

    it('should clear all entries', () => {
      cache.set('key1', { value: 'a' });
      cache.set('key2', { value: 'b' });
      cache.clear();

      expect(cache.size()).toBe(0);
      expect(cache.has('key1')).toBe(false);
    });
  });

  describe('Stale Detection', () => {
    it('should detect stale entries', async () => {
      cache.set('key1', { value: 'test' }, 10000); // Long TTL
      await new Promise((r) => setTimeout(r, 1100)); // Wait past stale threshold

      cache.get('key1'); // Should trigger stale detection

      const stats = cache.getStats();
      expect(stats.staleDetections).toBeGreaterThan(0);
    });

    it('should return stale entries', async () => {
      cache.set('key1', { value: 'test' }, 10000);
      await new Promise((r) => setTimeout(r, 1100));

      const stale = cache.getStaleEntries();
      expect(stale.length).toBeGreaterThan(0);
      expect(stale[0].key).toBe('key1');
    });

    it('should refresh entry TTL', () => {
      cache.set('key1', { value: 'test' }, 5000);
      const entry1 = cache.getEntry('key1')!;
      const originalExpiry = entry1.expiresAt;

      cache.refresh('key1', 10000);
      const entry2 = cache.getEntry('key1')!;

      expect(entry2.expiresAt).toBeGreaterThan(originalExpiry);
    });
  });

  describe('Metadata', () => {
    it('should store and retrieve metadata', () => {
      cache.set('key1', { value: 'test' }, 5000, { source: 'db', version: 1 });
      const entry = cache.getEntry('key1');

      expect(entry?.metadata).toEqual({ source: 'db', version: 1 });
    });

    it('should track access count', () => {
      cache.set('key1', { value: 'test' });
      cache.get('key1');
      cache.get('key1');
      cache.get('key1');

      const entry = cache.getEntry('key1')!;
      expect(entry.accessCount).toBe(3);
    });
  });

  describe('Concurrency (#423)', () => {
    it('should handle concurrent reads safely', async () => {
      cache.set('key1', { value: 'test' });

      const reads = await Promise.all(
        Array.from({ length: 10 }, () => Promise.resolve(cache.get('key1'))),
      );

      expect(reads.every((r) => r?.value === 'test')).toBe(true);
    });

    it('should handle concurrent writes with size constraints', async () => {
      const smallCache = new BoundedCacheService(5, 5000);

      const writes = Array.from({ length: 10 }, (_, i) =>
        Promise.resolve(smallCache.set(`key${i}`, { value: i })),
      );

      await Promise.all(writes);
      expect(smallCache.size()).toBeLessThanOrEqual(5);
    });

    it('should detect stale versions during concurrent access', async () => {
      cache.set('version:1', { data: 'v1' }, 10000);

      const reads = await Promise.all(
        Array.from({ length: 5 }, () =>
          new Promise((r) => {
            setTimeout(() => r(cache.get('version:1')), 100);
          }),
        ),
      );

      await new Promise((resolve) => setTimeout(resolve, 1200));

      cache.get('version:1'); // Triggers stale detection
      const stats = cache.getStats();

      expect(stats.staleDetections).toBeGreaterThan(0);
    });
  });

  describe('Bounded Cache Invalidation (#730)', () => {
    const adminActor: CacheInvalidationActor = { id: 'admin-1', role: 'maintainer' };
    const settlementActor: CacheInvalidationActor = { id: 'ops-1', permissions: ['reconcile_cache'] };
    const investorActor: CacheInvalidationActor = { id: 'inv-1', role: 'investor' };

    it('treats regex metacharacters in invalidatePrefix literally without ReDoS', () => {
      cache.set('bond.1[a]:holder', 1);
      cache.set('bondX1a:holder', 2);

      const removed = cache.invalidatePrefix('bond.1[a]:');
      expect(removed).toBe(1);
      expect(cache.has('bond.1[a]:holder')).toBe(false);
      expect(cache.has('bondX1a:holder')).toBe(true);
    });

    it('invalidates by reverse-indexed tag in O(K) and cleans up tag pointers', () => {
      cache.set('bond:1:meta', { v: 1 }, 10_000, { tags: ['bond:1', 'active'] });
      cache.set('bond:1:holders', { v: 2 }, 10_000, { tags: ['bond:1'] });
      cache.set('bond:2:meta', { v: 3 }, 10_000, { tags: ['bond:2', 'active'] });

      expect(cache.invalidateByTag('bond:1')).toBe(2);
      expect(cache.has('bond:1:meta')).toBe(false);
      expect(cache.has('bond:1:holders')).toBe(false);
      expect(cache.has('bond:2:meta')).toBe(true);
      expect(cache.getInvalidationMetrics().indexedTags).toBe(2); // bond:2 and active remain
    });

    it('enforces maxBatchSize bound across multi-pass invalidations', async () => {
      for (let i = 0; i < 5; i++) {
        cache.set(`holder:${i}`, { i }, 10_000);
      }

      const pass1 = await cache.invalidateBounded(
        { mode: 'prefix', prefix: 'holder:', maxBatchSize: 2, reason: 'Batch 1' },
        adminActor,
      );
      expect(pass1.status).toBe('COMPLETED');
      expect(pass1.invalidatedCount).toBe(2);
      expect(pass1.remainingCount).toBe(3);
      expect(pass1.completed).toBe(false);
      expect(pass1.snapshotId).toBeTruthy();

      const pass2 = await cache.invalidateBounded(
        { mode: 'prefix', prefix: 'holder:', maxBatchSize: 3, reason: 'Batch 2' },
        adminActor,
      );
      expect(pass2.invalidatedCount).toBe(3);
      expect(pass2.remainingCount).toBe(0);
      expect(pass2.completed).toBe(true);
    });

    it('invalidates Soroban ledger-anchored entries via liveUntilLedgerSeq and ledgerSeq', async () => {
      cache.set('soroban:entry:archived', { bal: 10n }, 60_000, {
        ledgerSeq: 4_800_000,
        liveUntilLedgerSeq: 4_820_000,
      });
      cache.set('soroban:entry:live', { bal: 20n }, 60_000, {
        ledgerSeq: 4_825_000,
        liveUntilLedgerSeq: 4_900_000,
      });

      const expiredResult = await cache.invalidateBounded(
        { mode: 'ledger_expired', currentLedgerSeq: 4_830_000 },
        settlementActor,
      );
      expect(expiredResult.invalidatedKeys).toEqual(['soroban:entry:archived']);
      expect(cache.has('soroban:entry:live')).toBe(true);

      const staleResult = await cache.invalidateBounded(
        { mode: 'ledger_before', minValidLedgerSeq: 4_826_000 },
        settlementActor,
      );
      expect(staleResult.invalidatedKeys).toEqual(['soroban:entry:live']);
    });

    it('supports dry-run preview without mutating cache entries', async () => {
      cache.set('bond:1', { v: 1 }, 10_000);
      cache.set('bond:2', { v: 2 }, 10_000);

      const preview = await cache.invalidateBounded(
        { mode: 'prefix', prefix: 'bond:', dryRun: true },
        adminActor,
      );
      expect(preview.status).toBe('DRY_RUN');
      expect(preview.dryRun).toBe(true);
      expect(preview.invalidatedCount).toBe(2);
      expect(preview.snapshotId).toBeNull();
      expect(cache.size()).toBe(2);
    });

    it('enforces authorization and blocks unauthorized actors without mutation', async () => {
      cache.set('bond:protected', { v: 1 }, 10_000);

      await expect(
        cache.invalidateBounded({ mode: 'keys', keys: ['bond:protected'] }, investorActor),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        cache.invalidateBounded({ mode: 'keys', keys: ['bond:protected'] }, { id: '' }),
      ).rejects.toThrow(ForbiddenException);

      expect(cache.has('bond:protected')).toBe(true);
    });

    it('rejects malformed requests and unsafe ReDoS regex patterns', async () => {
      await expect(
        cache.invalidateBounded({ mode: 'prefix', prefix: '', maxBatchSize: 2 }, adminActor),
      ).rejects.toThrow(BadRequestException);

      await expect(
        cache.invalidateBounded({ mode: 'keys', keys: ['k'], maxBatchSize: 0 }, adminActor),
      ).rejects.toThrow(BadRequestException);

      await expect(
        cache.invalidateBounded({ mode: 'pattern', pattern: '(a+)+$' }, adminActor),
      ).rejects.toThrow(BadRequestException);

      await expect(
        cache.invalidateBounded({ mode: 'ledger_expired', currentLedgerSeq: -5 }, adminActor),
      ).rejects.toThrow(BadRequestException);
    });

    it('handles idempotent retries and rejects conflicting operationId reuse', async () => {
      cache.set('bond:10', { v: 10 }, 10_000);
      cache.set('bond:11', { v: 11 }, 10_000);

      const first = await cache.invalidateBounded(
        { mode: 'keys', keys: ['bond:10'], operationId: 'inv-op-1' },
        adminActor,
      );
      expect(first.replayed).toBe(false);
      expect(first.invalidatedCount).toBe(1);

      // Re-insert key and replay same operationId: must return cached result without re-evicting
      cache.set('bond:10', { v: 99 }, 10_000);
      const replay = await cache.invalidateBounded(
        { mode: 'keys', keys: ['bond:10'], operationId: 'inv-op-1' },
        adminActor,
      );
      expect(replay.replayed).toBe(true);
      expect(replay.invalidatedCount).toBe(1);
      expect(cache.get('bond:10')).toEqual({ v: 99 });

      // Conflicting parameters under the same operationId must fail with ConflictException
      await expect(
        cache.invalidateBounded(
          { mode: 'keys', keys: ['bond:11'], operationId: 'inv-op-1' },
          adminActor,
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('retries transient propagation failures and supports explicit recovery retry', async () => {
      cache.set('bond:20', { v: 20 }, 10_000);
      let calls = 0;
      const flakyHook = jest.fn(async () => {
        calls++;
        if (calls < 2) throw new Error('Redis pubsub timeout');
      });

      const okOnRetry = await cache.invalidateBounded(
        { mode: 'keys', keys: ['bond:20'], maxRetries: 2, onInvalidate: flakyHook },
        adminActor,
      );
      expect(okOnRetry.status).toBe('COMPLETED');
      expect(okOnRetry.attempts).toBe(2);

      // Now simulate exhausted retries followed by explicit operator recovery retry
      cache.set('bond:21', { v: 21 }, 10_000);
      const failingHook = jest.fn(async () => {
        throw new Error('Replica unreachable');
      });
      const failed = await cache.invalidateBounded(
        {
          mode: 'keys',
          keys: ['bond:21'],
          operationId: 'inv-op-fail',
          maxRetries: 1,
          onInvalidate: failingHook,
        },
        adminActor,
      );
      expect(failed.status).toBe('PARTIAL_PROPAGATION_FAILED');
      expect(failed.attempts).toBe(2);
      expect(failed.propagationError).toContain('Replica unreachable');

      const recovered = await cache.retryInvalidationPropagation(
        'inv-op-fail',
        adminActor,
        async () => {},
      );
      expect(recovered.status).toBe('COMPLETED');
      expect(recovered.attempts).toBe(1);
    });

    it('rolls back unexpired invalidated entries and skips expired ones', async () => {
      cache.set('bond:live', { v: 'live' }, 60_000, { tags: ['rollback-tag'] });
      cache.set('bond:short', { v: 'short' }, 10);

      const inv = await cache.invalidateBounded(
        { mode: 'prefix', prefix: 'bond:', reason: 'Accidental sweep' },
        adminActor,
      );
      expect(cache.size()).toBe(0);
      expect(inv.snapshotId).toBeTruthy();

      await new Promise((r) => setTimeout(r, 25));

      expect(() => cache.rollbackInvalidation(inv.snapshotId!, investorActor)).toThrow(ForbiddenException);

      const rb = cache.rollbackInvalidation(inv.snapshotId!, adminActor, 'Restore after accidental sweep');
      expect(rb.restoredCount).toBe(1);
      expect(rb.skippedExpiredCount).toBe(1);
      expect(rb.restoredKeys).toEqual(['bond:live']);
      expect(cache.get('bond:live')).toEqual({ v: 'live' });
      expect(cache.has('bond:short')).toBe(false);
      // Tag index must also be restored
      expect(cache.invalidateByTag('rollback-tag')).toBe(1);
      // Snapshot is single-use
      expect(() => cache.rollbackInvalidation(inv.snapshotId!, adminActor)).toThrow(BadRequestException);
    });

    it('rejects refresh on expired entries and maintains O(1) LRU order', async () => {
      cache.set('expiring', { v: 1 }, 20);
      await new Promise((r) => setTimeout(r, 40));
      expect(cache.refresh('expiring', 5000)).toBe(false);

      const small = new BoundedCacheService<number>(2, 10_000);
      small.set('a', 1);
      small.set('b', 2);
      small.refresh('a', 10_000); // promotes 'a' to MRU, 'b' becomes LRU
      small.set('c', 3); // must evict 'b'
      expect(small.has('a')).toBe(true);
      expect(small.has('b')).toBe(false);
      expect(small.has('c')).toBe(true);
    });

    it('instantiates cleanly via NestJS DI container with default bounds', async () => {
      const moduleRef = await Test.createTestingModule({
        providers: [BoundedCacheService],
      }).compile();
      const injected = moduleRef.get(BoundedCacheService);
      injected.set('di:key', 'ok');
      expect(injected.get('di:key')).toBe('ok');
      expect(injected.getStats().maxSize).toBe(1000);
    });
  });
});

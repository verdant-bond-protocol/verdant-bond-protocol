import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { DeterministicBackfillCheckpointService } from './deterministic-checkpoint.service';

describe('DeterministicBackfillCheckpointService (#781)', () => {
  let service: DeterministicBackfillCheckpointService;

  beforeEach(() => {
    service = new DeterministicBackfillCheckpointService();
  });

  describe('normal path & determinism', () => {
    it('commits hash-chained checkpoints and produces identical digests regardless of event order', () => {
      const cp1 = service.commitCheckpoint({
        indexerId: 'bond-ledger-v1',
        rangeStart: 100,
        rangeEnd: 199,
        events: [
          { ledgerSeq: 120, eventId: 'ev-2', amountDelta: 500 },
          { ledgerSeq: 105, eventId: 'ev-1', amountDelta: 1000 },
        ],
        actor: 'ops-1',
        actorRoles: ['indexer_operator'],
      });

      const cp2 = service.commitCheckpoint({
        indexerId: 'bond-ledger-v1',
        rangeStart: 200,
        rangeEnd: 299,
        events: [{ ledgerSeq: 210, eventId: 'ev-3', amountDelta: -200 }],
        actor: 'ops-1',
        actorRoles: ['indexer_operator'],
      });

      expect(cp1.replayed).toBe(false);
      expect(cp1.cumulativeAmount).toBe(1500);
      expect(cp2.cumulativeAmount).toBe(1300);
      expect(cp2.previousCheckpointHash).toBe(cp1.checkpointHash);

      const verification = service.verifyCheckpointChain('bond-ledger-v1');
      expect(verification).toEqual({
        valid: true,
        indexerId: 'bond-ledger-v1',
        checkpointCount: 2,
        finalCumulativeAmount: 1300,
      });

      // Second independent service receiving events in reverse order produces identical hash
      const other = new DeterministicBackfillCheckpointService();
      const otherCp1 = other.commitCheckpoint({
        indexerId: 'bond-ledger-v1',
        rangeStart: 100,
        rangeEnd: 199,
        events: [
          { ledgerSeq: 105, eventId: 'ev-1', amountDelta: 1000 },
          { ledgerSeq: 120, eventId: 'ev-2', amountDelta: 500 },
        ],
        actor: 'ops-2',
        actorRoles: ['admin'],
      });
      expect(otherCp1.eventsDigest).toBe(cp1.eventsDigest);
      expect(otherCp1.checkpointHash).toBe(cp1.checkpointHash);
    });
  });

  describe('failure paths', () => {
    it('rejects overlapping ranges, out-of-range events, and duplicate event IDs', () => {
      service.commitCheckpoint({
        indexerId: 'bond-ledger-v1',
        rangeStart: 100,
        rangeEnd: 199,
        events: [{ ledgerSeq: 110, eventId: 'ev-1', amountDelta: 100 }],
        actor: 'ops-1',
        actorRoles: ['admin'],
      });

      expect(() =>
        service.commitCheckpoint({
          indexerId: 'bond-ledger-v1',
          rangeStart: 150,
          rangeEnd: 250,
          events: [],
          actor: 'ops-1',
          actorRoles: ['admin'],
        }),
      ).toThrow(BadRequestException);

      expect(() =>
        service.commitCheckpoint({
          indexerId: 'bond-ledger-v1',
          rangeStart: 200,
          rangeEnd: 299,
          events: [{ ledgerSeq: 300, eventId: 'ev-oob', amountDelta: 10 }],
          actor: 'ops-1',
          actorRoles: ['admin'],
        }),
      ).toThrow(BadRequestException);

      expect(() =>
        service.commitCheckpoint({
          indexerId: 'bond-ledger-v1',
          rangeStart: 200,
          rangeEnd: 299,
          events: [
            { ledgerSeq: 201, eventId: 'dup', amountDelta: 10 },
            { ledgerSeq: 202, eventId: 'dup', amountDelta: 20 },
          ],
          actor: 'ops-1',
          actorRoles: ['admin'],
        }),
      ).toThrow(BadRequestException);
    });

    it('detects tampered checkpoint hashes and cumulative amount drift during chain verification', () => {
      const cp1 = service.commitCheckpoint({
        indexerId: 'bond-ledger-v1',
        rangeStart: 1,
        rangeEnd: 10,
        events: [{ ledgerSeq: 5, eventId: 'e1', amountDelta: 500 }],
        actor: 'ops-1',
        actorRoles: ['admin'],
      });

      const tamperedAmount = [{ ...cp1, cumulativeAmount: 999 }];
      expect(service.verifyCheckpointChain('bond-ledger-v1', tamperedAmount)).toMatchObject({
        valid: false,
        reason: 'CUMULATIVE_AMOUNT_MISMATCH',
      });

      const tamperedHash = [{ ...cp1, checkpointHash: 'f'.repeat(64) }];
      expect(service.verifyCheckpointChain('bond-ledger-v1', tamperedHash)).toMatchObject({
        valid: false,
        reason: 'HASH_MISMATCH',
      });
    });
  });

  describe('retry and rollback paths', () => {
    it('replays identical range retries without double-counting and rejects conflicting retries', () => {
      const req = {
        indexerId: 'bond-ledger-v1',
        rangeStart: 10,
        rangeEnd: 20,
        events: [{ ledgerSeq: 12, eventId: 'e1', amountDelta: 250 }],
        actor: 'ops-1',
        actorRoles: ['indexer_operator'] as const,
      };

      const first = service.commitCheckpoint(req);
      const retry = service.commitCheckpoint(req);

      expect(first.replayed).toBe(false);
      expect(retry.replayed).toBe(true);
      expect(retry.checkpointHash).toBe(first.checkpointHash);
      expect(service.getCheckpoints('bond-ledger-v1')).toHaveLength(1);

      expect(() =>
        service.commitCheckpoint({
          ...req,
          events: [{ ledgerSeq: 12, eventId: 'e1', amountDelta: 999 }],
        }),
      ).toThrow(ConflictException);
    });

    it('rolls back to a verified checkpoint and allows clean re-indexing', () => {
      const cp1 = service.commitCheckpoint({
        indexerId: 'bond-ledger-v1',
        rangeStart: 1,
        rangeEnd: 10,
        events: [{ ledgerSeq: 2, eventId: 'e1', amountDelta: 100 }],
        actor: 'ops-1',
        actorRoles: ['admin'],
      });
      service.commitCheckpoint({
        indexerId: 'bond-ledger-v1',
        rangeStart: 11,
        rangeEnd: 20,
        events: [{ ledgerSeq: 15, eventId: 'e2', amountDelta: 300 }],
        actor: 'ops-1',
        actorRoles: ['admin'],
      });

      const rollback = service.rollbackToCheckpoint(
        'bond-ledger-v1',
        cp1.checkpointHash,
        'ops-1',
        ['admin'],
      );
      expect(rollback.rolledBackCount).toBe(1);
      expect(rollback.currentHead.checkpointHash).toBe(cp1.checkpointHash);
      expect(service.verifyCheckpointChain('bond-ledger-v1').finalCumulativeAmount).toBe(100);
    });
  });

  describe('authorization paths', () => {
    it('blocks unauthorized actors from committing or rolling back checkpoints', () => {
      expect(() =>
        service.commitCheckpoint({
          indexerId: 'bond-ledger-v1',
          rangeStart: 1,
          rangeEnd: 10,
          events: [],
          actor: 'viewer-1',
          actorRoles: ['auditor'],
        }),
      ).toThrow(ForbiddenException);

      expect(() =>
        service.rollbackToCheckpoint('bond-ledger-v1', 'abc', '', ['admin']),
      ).toThrow(ForbiddenException);
    });
  });
});

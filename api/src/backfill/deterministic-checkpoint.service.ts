import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { stableStringify } from '../audit/audit.canonical';

/**
 * Deterministic indexer backfill checkpoints (#781).
 *
 * Produces hash-chained, order-independent checkpoints for indexer backfill
 * ranges so that replaying or resuming a backfill from any checkpoint yields
 * identical ledger totals and state digests without double-counting.
 */

export const CHECKPOINT_OPERATOR_ROLES = ['admin', 'indexer_operator'] as const;

export interface IndexedLedgerEvent {
  ledgerSeq: number;
  eventId: string;
  /** Signed integer financial delta (e.g. stroops / bond units). */
  amountDelta: number;
}

export interface CommitCheckpointRequest {
  indexerId: string;
  rangeStart: number;
  rangeEnd: number;
  events: readonly IndexedLedgerEvent[];
  actor: string;
  actorRoles: readonly string[];
}

export interface DeterministicCheckpoint {
  indexerId: string;
  sequence: number;
  rangeStart: number;
  rangeEnd: number;
  eventCount: number;
  rangeAmountDelta: number;
  cumulativeAmount: number;
  previousCheckpointHash: string;
  eventsDigest: string;
  checkpointHash: string;
  committedBy: string;
  replayed: boolean;
}

export interface CheckpointChainVerification {
  valid: boolean;
  indexerId: string;
  checkpointCount: number;
  finalCumulativeAmount: number;
  reason?: 'HASH_MISMATCH' | 'CHAIN_LINK_BROKEN' | 'CUMULATIVE_AMOUNT_MISMATCH' | 'NON_MONOTONIC_RANGE';
  failedAtSequence?: number;
}

const GENESIS_HASH = '0'.repeat(64);

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

@Injectable()
export class DeterministicBackfillCheckpointService {
  private readonly chains = new Map<string, DeterministicCheckpoint[]>();

  /**
   * Commit a deterministic checkpoint for `[rangeStart, rangeEnd]`.
   *
   * - Events are canonically sorted by `(ledgerSeq, eventId)` before hashing,
   *   so out-of-order delivery within a batch yields the exact same digest.
   * - Retrying an already-committed range with identical events replays the
   *   stored checkpoint (`replayed: true`) without double-counting.
   * - Retrying an already-committed range with different events throws 409.
   */
  commitCheckpoint(req: CommitCheckpointRequest): DeterministicCheckpoint {
    this.assertAuthorized(req.actor, req.actorRoles);

    if (!req.indexerId || req.indexerId.trim().length === 0) {
      throw new BadRequestException('indexerId is required');
    }
    if (
      !Number.isInteger(req.rangeStart) ||
      !Number.isInteger(req.rangeEnd) ||
      req.rangeStart < 0 ||
      req.rangeEnd < req.rangeStart
    ) {
      throw new BadRequestException('Invalid ledger range: require 0 <= rangeStart <= rangeEnd');
    }

    // Validate events and deduplicate / sort canonically
    const seenEventIds = new Set<string>();
    const canonicalEvents: IndexedLedgerEvent[] = [];
    let rangeAmountDelta = 0;

    for (const ev of req.events) {
      if (!Number.isInteger(ev.ledgerSeq) || ev.ledgerSeq < req.rangeStart || ev.ledgerSeq > req.rangeEnd) {
        throw new BadRequestException(
          `Event ${ev.eventId} ledgerSeq ${ev.ledgerSeq} is outside [${req.rangeStart}, ${req.rangeEnd}]`,
        );
      }
      if (!Number.isInteger(ev.amountDelta)) {
        throw new BadRequestException(`Event ${ev.eventId} amountDelta must be an integer`);
      }
      if (seenEventIds.has(ev.eventId)) {
        throw new BadRequestException(`Duplicate eventId in batch: ${ev.eventId}`);
      }
      seenEventIds.add(ev.eventId);
      canonicalEvents.push({
        ledgerSeq: ev.ledgerSeq,
        eventId: ev.eventId,
        amountDelta: ev.amountDelta,
      });
      rangeAmountDelta += ev.amountDelta;
    }

    canonicalEvents.sort((a, b) =>
      a.ledgerSeq !== b.ledgerSeq ? a.ledgerSeq - b.ledgerSeq : a.eventId.localeCompare(b.eventId),
    );
    const eventsDigest = sha256(stableStringify(canonicalEvents));

    const chain = this.chains.get(req.indexerId) ?? [];

    // Retry / idempotency check against existing committed ranges
    const existing = chain.find(
      (cp) => cp.rangeStart === req.rangeStart && cp.rangeEnd === req.rangeEnd,
    );
    if (existing) {
      if (existing.eventsDigest !== eventsDigest) {
        throw new ConflictException(
          `Range [${req.rangeStart}, ${req.rangeEnd}] already committed with a different eventsDigest`,
        );
      }
      return { ...existing, replayed: true };
    }

    const prev = chain.length > 0 ? chain[chain.length - 1] : undefined;
    if (prev && req.rangeStart <= prev.rangeEnd) {
      throw new BadRequestException(
        `Non-monotonic or overlapping range [${req.rangeStart}, ${req.rangeEnd}] after previous rangeEnd ${prev.rangeEnd}`,
      );
    }

    const sequence = prev ? prev.sequence + 1 : 1;
    const previousCheckpointHash = prev ? prev.checkpointHash : GENESIS_HASH;
    const cumulativeAmount = (prev ? prev.cumulativeAmount : 0) + rangeAmountDelta;

    const checkpointHash = this.computeCheckpointHash({
      indexerId: req.indexerId,
      sequence,
      rangeStart: req.rangeStart,
      rangeEnd: req.rangeEnd,
      eventCount: canonicalEvents.length,
      rangeAmountDelta,
      cumulativeAmount,
      previousCheckpointHash,
      eventsDigest,
    });

    const checkpoint: DeterministicCheckpoint = {
      indexerId: req.indexerId,
      sequence,
      rangeStart: req.rangeStart,
      rangeEnd: req.rangeEnd,
      eventCount: canonicalEvents.length,
      rangeAmountDelta,
      cumulativeAmount,
      previousCheckpointHash,
      eventsDigest,
      checkpointHash,
      committedBy: req.actor,
      replayed: false,
    };

    chain.push(checkpoint);
    this.chains.set(req.indexerId, chain);
    return checkpoint;
  }

  /**
   * Roll back an indexer's checkpoint chain to a specific verified checkpointHash,
   * discarding all subsequent checkpoints so the backfill can be safely re-run.
   */
  rollbackToCheckpoint(
    indexerId: string,
    targetCheckpointHash: string,
    actor: string,
    actorRoles: readonly string[],
  ): { rolledBackCount: number; currentHead: DeterministicCheckpoint } {
    this.assertAuthorized(actor, actorRoles);

    const chain = this.chains.get(indexerId);
    if (!chain || chain.length === 0) {
      throw new BadRequestException(`No checkpoints found for indexer "${indexerId}"`);
    }

    const idx = chain.findIndex((cp) => cp.checkpointHash === targetCheckpointHash);
    if (idx === -1) {
      throw new BadRequestException(
        `Target checkpointHash "${targetCheckpointHash}" not found for indexer "${indexerId}"`,
      );
    }

    const rolledBackCount = chain.length - 1 - idx;
    const truncated = chain.slice(0, idx + 1);
    this.chains.set(indexerId, truncated);

    return {
      rolledBackCount,
      currentHead: truncated[truncated.length - 1],
    };
  }

  getCheckpoints(indexerId: string): DeterministicCheckpoint[] {
    return [...(this.chains.get(indexerId) ?? [])];
  }

  /**
   * Verify hash-chain continuity, monotonic ledger ranges, and cumulative
   * financial totals across all checkpoints for an indexer (read-only).
   */
  verifyCheckpointChain(
    indexerId: string,
    overrideChain?: readonly DeterministicCheckpoint[],
  ): CheckpointChainVerification {
    const chain = overrideChain ?? this.chains.get(indexerId) ?? [];
    let expectedPrevHash = GENESIS_HASH;
    let runningAmount = 0;
    let lastRangeEnd = -1;

    for (const cp of chain) {
      if (cp.previousCheckpointHash !== expectedPrevHash) {
        return {
          valid: false,
          indexerId,
          checkpointCount: chain.length,
          finalCumulativeAmount: runningAmount,
          reason: 'CHAIN_LINK_BROKEN',
          failedAtSequence: cp.sequence,
        };
      }
      if (cp.rangeStart <= lastRangeEnd || cp.rangeEnd < cp.rangeStart) {
        return {
          valid: false,
          indexerId,
          checkpointCount: chain.length,
          finalCumulativeAmount: runningAmount,
          reason: 'NON_MONOTONIC_RANGE',
          failedAtSequence: cp.sequence,
        };
      }
      runningAmount += cp.rangeAmountDelta;
      if (cp.cumulativeAmount !== runningAmount) {
        return {
          valid: false,
          indexerId,
          checkpointCount: chain.length,
          finalCumulativeAmount: runningAmount,
          reason: 'CUMULATIVE_AMOUNT_MISMATCH',
          failedAtSequence: cp.sequence,
        };
      }

      const expectedHash = this.computeCheckpointHash({
        indexerId: cp.indexerId,
        sequence: cp.sequence,
        rangeStart: cp.rangeStart,
        rangeEnd: cp.rangeEnd,
        eventCount: cp.eventCount,
        rangeAmountDelta: cp.rangeAmountDelta,
        cumulativeAmount: cp.cumulativeAmount,
        previousCheckpointHash: cp.previousCheckpointHash,
        eventsDigest: cp.eventsDigest,
      });
      if (expectedHash !== cp.checkpointHash) {
        return {
          valid: false,
          indexerId,
          checkpointCount: chain.length,
          finalCumulativeAmount: runningAmount,
          reason: 'HASH_MISMATCH',
          failedAtSequence: cp.sequence,
        };
      }

      expectedPrevHash = cp.checkpointHash;
      lastRangeEnd = cp.rangeEnd;
    }

    return {
      valid: true,
      indexerId,
      checkpointCount: chain.length,
      finalCumulativeAmount: runningAmount,
    };
  }

  private computeCheckpointHash(fields: {
    indexerId: string;
    sequence: number;
    rangeStart: number;
    rangeEnd: number;
    eventCount: number;
    rangeAmountDelta: number;
    cumulativeAmount: number;
    previousCheckpointHash: string;
    eventsDigest: string;
  }): string {
    return sha256(stableStringify(fields));
  }

  private assertAuthorized(actor: string, actorRoles: readonly string[]): void {
    if (!actor || actor.trim().length === 0) {
      throw new ForbiddenException('Checkpoint mutation requires an authenticated actor');
    }
    const ok = actorRoles.some((r) =>
      (CHECKPOINT_OPERATOR_ROLES as readonly string[]).includes(r),
    );
    if (!ok) {
      throw new ForbiddenException(
        `Actor "${actor}" lacks required role (${CHECKPOINT_OPERATOR_ROLES.join(' or ')})`,
      );
    }
  }
}

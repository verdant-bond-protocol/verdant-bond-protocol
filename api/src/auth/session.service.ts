import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { RedisService } from '../common/services/redis.service';
import {
  BatchSecurityInvalidationResult,
  canRevokeSessions,
  canTriggerSecurityInvalidation,
  SECURITY_EVENT_TYPES,
  SecurityEventInvalidationInput,
  SecurityEventInvalidationRecord,
  SecurityEventType,
  SESSION_EPOCH_TTL_SECONDS,
  SessionActor,
  SessionClaims,
  SessionInvalidationScope,
} from './session-revocation.interface';

const MAX_MIRROR_ENTRIES = 50_000;
const MAX_SECURITY_EVENT_CACHE = 10_000;
const MAX_HISTORY_PER_WALLET = 200;
const MAX_SECURITY_EVENT_BATCH = 500;

/**
 * Stale-session and token-revocation handling.
 *
 * Two independent mechanisms, both checked on every authenticated request:
 *
 *  - a per-wallet **epoch** (`sv` claim). `revokeAll` increments it, so every
 *    token minted at an older version is stale — "sign out everywhere".
 *  - a per-session **jti deny-list**. `revokeToken` adds one session id, so a
 *    single device can be logged out without touching the others.
 *
 * Redis is the source of truth; an in-process mirror is a fallback for a short
 * Redis outage. By default a revocation check **fails closed** when neither
 * Redis nor the mirror can answer, so a revoked token is never honoured during
 * an outage. `SESSION_REVOCATION_FAIL_OPEN=true` (or `setFailOpen(true)`) opts
 * into fail-open for operators who prefer availability; see the runbook.
 *
 * Legacy tokens without `sv`/`jti` are treated as version 0 with no jti. They
 * remain valid while the wallet's epoch is 0, and are invalidated by the first
 * `revokeAll` — see the migration section in
 * `docs/token-revocation-and-stale-sessions.md`.
 */
@Injectable()
export class SessionService {
  private readonly logger = new Logger(SessionService.name);
  private readonly epochMemory = new Map<string, { value: number; expiresAt: number }>();
  private readonly revokedMemory = new Map<string, number>();
  /** O(1) idempotency mirror for processed security invalidation events (#721). */
  private readonly securityEventMemory = new Map<string, SecurityEventInvalidationRecord>();
  /** O(1) per-wallet history index (bounded to MAX_HISTORY_PER_WALLET entries per wallet). */
  private readonly securityHistoryByWallet = new Map<string, SecurityEventInvalidationRecord[]>();
  private failOpen = process.env.SESSION_REVOCATION_FAIL_OPEN === 'true';

  constructor(private readonly redis: RedisService) {}

  /** Test/ops override for the documented fail-open recovery lever. */
  setFailOpen(value: boolean): void {
    this.failOpen = value;
  }

  private static epochKey(address: string): string {
    return `session:epoch:${address.toLowerCase()}`;
  }

  private static jtiKey(jti: string): string {
    return `session:revoked:${jti}`;
  }

  private static securityEventKey(eventId: string): string {
    return `session:sec-event:${eventId}`;
  }

  /** Mint the claims a newly issued token pair must carry. */
  async issue(address: string): Promise<{ sessionVersion: number; jti: string }> {
    return { sessionVersion: await this.currentVersion(address), jti: crypto.randomUUID() };
  }

  async currentVersion(address: string): Promise<number> {
    const key = SessionService.epochKey(address);
    let raw: string | null;
    try {
      raw = await this.redis.getOrThrow(key);
    } catch (error) {
      const mirrored = this.epochMemory.get(address.toLowerCase());
      if (mirrored && mirrored.expiresAt > Date.now()) return mirrored.value;
      if (this.failOpen) return 0;
      throw new ServiceUnavailableException('Session state is unavailable');
    }
    if (raw === null) return 0;
    const version = Number(raw);
    return Number.isInteger(version) && version >= 0 ? version : 0;
  }

  /**
   * Revoke every session of `address` by bumping its epoch.
   * Idempotent in effect: repeating it only makes older tokens even staler.
   */
  async revokeAll(address: string, actor: SessionActor, reason = 'revoked'): Promise<number> {
    if (!canRevokeSessions(actor, address)) {
      throw new ForbiddenException('You may only revoke your own sessions');
    }
    const key = SessionService.epochKey(address);
    try {
      const version = await this.redis.incrOrThrow(key);
      await this.redis.expire(key, SESSION_EPOCH_TTL_SECONDS);
      this.mirrorEpoch(address, version);
      this.logger.warn(`sessions revoked for ${address} (epoch ${version}): ${reason}`);
      return version;
    } catch (error) {
      if (!this.failOpen) {
        throw new ServiceUnavailableException('Session revocation is unavailable; retry the request');
      }
      const version = (await this.currentVersion(address)) + 1;
      this.mirrorEpoch(address, version);
      return version;
    }
  }

  /** Revoke one session (access + refresh pair) by its `jti`. Safe to repeat. */
  async revokeToken(jti: string, ttlSeconds = SESSION_EPOCH_TTL_SECONDS): Promise<void> {
    if (!jti) throw new ForbiddenException('Missing session id');
    const stored = await this.redis.set(
      SessionService.jtiKey(jti),
      JSON.stringify({ revokedAt: Date.now() }),
      { EX: ttlSeconds },
    );
    this.setBounded(this.revokedMemory, jti, Date.now() + ttlSeconds * 1000, MAX_MIRROR_ENTRIES);
    if (stored === null && !this.failOpen) {
      throw new ServiceUnavailableException('Session revocation is unavailable; retry the request');
    }
  }

  async isJtiRevoked(jti: string): Promise<boolean> {
    const key = SessionService.jtiKey(jti);
    let raw: string | null;
    try {
      raw = await this.redis.getOrThrow(key);
    } catch (error) {
      const mirroredUntil = this.revokedMemory.get(jti);
      if (mirroredUntil !== undefined) return mirroredUntil > Date.now();
      if (this.failOpen) return false;
      throw new ServiceUnavailableException('Session state is unavailable');
    }
    return raw !== null;
  }

  /** Reject a stale or revoked token. Called by JwtStrategy and refresh. */
  async assertActive(claims: SessionClaims): Promise<void> {
    if (claims.jti && (await this.isJtiRevoked(claims.jti))) {
      throw new UnauthorizedException('Session has been revoked. Please sign in again.');
    }
    const current = await this.currentVersion(claims.sub);
    if ((claims.sv ?? 0) !== current) {
      throw new UnauthorizedException('Session is stale. Please sign in again.');
    }
  }

  /**
   * Security-event-driven session invalidation with idempotent `eventId`
   * deduplication (#721).
   *
   * Semantics:
   *  - Normal: Invalidates all sessions for `targetAddress` (wallet epoch bump)
   *    or one targeted session (`jti` deny-list) and records an auditable event.
   *  - Failure: Rejects malformed inputs (`400`) and fails closed (`503`) if
   *    Redis is unavailable (unless `failOpen` is enabled) WITHOUT marking
   *    `eventId` consumed, so subsequent retries execute cleanly.
   *  - Retry: Replaying an already-applied `eventId` returns
   *    `status: 'deduplicated'` in O(1) without bumping the wallet epoch again,
   *    so newly authenticated sessions created after key rotation are never
   *    accidentally invalidated by event-bus retries.
   *  - Authorization: Enforces `canTriggerSecurityInvalidation()` before any
   *    store lookup or mutation.
   *
   * Time Complexity: O(1) per event.
   * Space Complexity: O(min(E, MAX_SECURITY_EVENT_CACHE)) bounded.
   */
  async invalidateOnSecurityEvent(
    input: SecurityEventInvalidationInput,
    actor: SessionActor,
  ): Promise<SecurityEventInvalidationRecord> {
    const eventId = input?.eventId?.trim();
    const targetAddress = input?.targetAddress?.trim();
    const eventType = input?.eventType;
    const scope: SessionInvalidationScope = input?.scope ?? 'all_sessions';

    if (!eventId) {
      throw new BadRequestException('eventId is required for security-event invalidation');
    }
    if (!targetAddress) {
      throw new BadRequestException('targetAddress is required for security-event invalidation');
    }
    if (!SECURITY_EVENT_TYPES.includes(eventType as SecurityEventType)) {
      throw new BadRequestException(`Unsupported security event type: ${String(eventType)}`);
    }
    if (scope !== 'all_sessions' && scope !== 'single_session') {
      throw new BadRequestException(`Unsupported invalidation scope: ${String(scope)}`);
    }
    if (scope === 'single_session' && !input.jti?.trim()) {
      throw new BadRequestException('jti is required when scope is single_session');
    }

    if (!canTriggerSecurityInvalidation(actor, targetAddress, eventType)) {
      throw new ForbiddenException(
        `Not authorized to trigger ${eventType} session invalidation for ${targetAddress}`,
      );
    }

    const existing = await this.lookupProcessedSecurityEvent(eventId);
    if (existing) {
      if (existing.targetAddress.toLowerCase() !== targetAddress.toLowerCase()) {
        throw new BadRequestException(
          `Security eventId ${eventId} was already processed for a different target wallet`,
        );
      }
      return { ...existing, status: 'deduplicated' };
    }

    const reason = input.reason?.trim() || `security_event:${eventType}`;
    const previousEpoch = await this.currentVersion(targetAddress);
    let newEpoch = previousEpoch;
    let revokedJti: string | undefined;

    if (scope === 'single_session') {
      revokedJti = input.jti!.trim();
      await this.revokeToken(revokedJti);
    } else {
      newEpoch = await this.revokeAll(targetAddress, actor, reason);
    }

    const record: SecurityEventInvalidationRecord = {
      eventId,
      eventType,
      targetAddress,
      scope,
      actorAddress: actor.walletAddress,
      previousEpoch,
      newEpoch,
      revokedJti,
      status: 'invalidated',
      invalidatedAt: new Date().toISOString(),
      reason,
    };

    await this.recordProcessedSecurityEvent(record);
    this.logger.warn(
      `Security event ${eventType} (${eventId}) invalidated ${scope} for ${targetAddress} (epoch ${previousEpoch} -> ${newEpoch})`,
    );
    return { ...record };
  }

  /**
   * Process a bounded batch of security-event invalidations with partial-failure
   * isolation (#721). Failed items are reported with `retryable` flags and never
   * block unrelated wallets in the same batch.
   *
   * Time Complexity: O(B) for batch size B <= 500.
   * Space Complexity: O(B).
   */
  async invalidateSessionsForSecurityEvents(
    inputs: SecurityEventInvalidationInput[],
    actor: SessionActor,
  ): Promise<BatchSecurityInvalidationResult> {
    if (!Array.isArray(inputs)) {
      throw new BadRequestException('events must be an array');
    }
    if (inputs.length > MAX_SECURITY_EVENT_BATCH) {
      throw new BadRequestException(
        `Batch size ${inputs.length} exceeds maximum allowed (${MAX_SECURITY_EVENT_BATCH})`,
      );
    }

    const result: BatchSecurityInvalidationResult = {
      succeeded: [],
      deduplicated: [],
      failed: [],
    };

    for (const input of inputs) {
      try {
        const record = await this.invalidateOnSecurityEvent(input, actor);
        if (record.status === 'deduplicated') {
          result.deduplicated.push(record);
        } else {
          result.succeeded.push(record);
        }
      } catch (err) {
        result.failed.push({
          eventId: input?.eventId ?? '',
          targetAddress: input?.targetAddress ?? '',
          error: err instanceof Error ? err.message : String(err),
          retryable: err instanceof ServiceUnavailableException,
        });
      }
    }

    return result;
  }

  /**
   * Read the security-event invalidation history for a wallet in O(H) time (#721).
   * Restricted to the wallet owner or authorized session-revocation operators.
   */
  getSecurityInvalidationHistory(
    targetAddress: string,
    actor: SessionActor,
  ): SecurityEventInvalidationRecord[] {
    if (!canRevokeSessions(actor, targetAddress)) {
      throw new ForbiddenException('You may only inspect security invalidation history for your own wallet');
    }
    const entries = this.securityHistoryByWallet.get(targetAddress.toLowerCase()) ?? [];
    return entries.map((entry) => ({ ...entry }));
  }

  private async lookupProcessedSecurityEvent(
    eventId: string,
  ): Promise<SecurityEventInvalidationRecord | null> {
    const key = SessionService.securityEventKey(eventId);
    try {
      const raw = await this.redis.getOrThrow(key);
      if (raw) {
        const parsed = JSON.parse(raw) as SecurityEventInvalidationRecord;
        this.cacheSecurityEvent(parsed);
        return parsed;
      }
      return null;
    } catch {
      const mirrored = this.securityEventMemory.get(eventId);
      if (mirrored) return mirrored;
      if (this.failOpen) return null;
      throw new ServiceUnavailableException('Security event deduplication state is unavailable');
    }
  }

  private async recordProcessedSecurityEvent(
    record: SecurityEventInvalidationRecord,
  ): Promise<void> {
    this.cacheSecurityEvent(record);
    const key = SessionService.securityEventKey(record.eventId);
    await this.redis.set(key, JSON.stringify(record), { EX: SESSION_EPOCH_TTL_SECONDS });
  }

  private cacheSecurityEvent(record: SecurityEventInvalidationRecord): void {
    const alreadyCached = this.securityEventMemory.has(record.eventId);
    this.setBounded(
      this.securityEventMemory,
      record.eventId,
      record,
      MAX_SECURITY_EVENT_CACHE,
    );
    if (!alreadyCached) {
      const walletKey = record.targetAddress.toLowerCase();
      const history = this.securityHistoryByWallet.get(walletKey) ?? [];
      history.push(record);
      if (history.length > MAX_HISTORY_PER_WALLET) {
        history.shift();
      }
      this.securityHistoryByWallet.set(walletKey, history);
    }
  }

  private setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
    if (!map.has(key) && map.size >= maxSize) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) {
        map.delete(oldestKey);
      }
    }
    map.set(key, value);
  }

  private mirrorEpoch(address: string, value: number): void {
    this.setBounded(
      this.epochMemory,
      address.toLowerCase(),
      { value, expiresAt: Date.now() + SESSION_EPOCH_TTL_SECONDS * 1000 },
      MAX_MIRROR_ENTRIES,
    );
  }
}

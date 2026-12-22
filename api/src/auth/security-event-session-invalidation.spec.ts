import {
  BadRequestException,
  ForbiddenException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { SessionService } from './session.service';
import {
  canTriggerSecurityInvalidation,
  SecurityEventInvalidationInput,
} from './session-revocation.interface';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { RbacService } from './rbac.service';
import { Permission, Role } from './rbac';
import { KycStatus } from '../common/interfaces/authenticated-request.interface';

describe('Security-event session invalidation (#721)', () => {
  const USER = 'GUSERWALLETADDRESS00000000000000000000000000000000000001';
  const OTHER = 'GOTHERWALLETADDRESS0000000000000000000000000000000000002';
  const ADMIN = 'GADMINWALLETADDRESS0000000000000000000000000000000000003';

  let store: Map<string, string>;
  let failing: boolean;
  let sessions: SessionService;

  const redis = {
    getOrThrow: jest.fn(async (key: string) => {
      if (failing) throw new Error('redis unavailable');
      return store.get(key) ?? null;
    }),
    incrOrThrow: jest.fn(async (key: string) => {
      if (failing) throw new Error('redis unavailable');
      const next = Number(store.get(key) ?? '0') + 1;
      store.set(key, String(next));
      return next;
    }),
    expire: jest.fn(async () => true),
    set: jest.fn(async (key: string, value: string) => {
      if (failing) return null;
      store.set(key, value);
      return 'OK';
    }),
  };

  beforeEach(() => {
    store = new Map();
    failing = false;
    sessions = new SessionService(redis as never);
    sessions.setFailOpen(false);
    jest.clearAllMocks();
  });

  describe('normal paths', () => {
    it('invalidates all wallet sessions on KEY_COMPROMISE and records auditable history', async () => {
      const issued = await sessions.issue(USER);
      const record = await sessions.invalidateOnSecurityEvent(
        {
          eventId: 'sec-evt-1',
          eventType: 'KEY_COMPROMISE',
          targetAddress: USER,
          reason: 'Signer key rotated after leak',
        },
        { walletAddress: USER },
      );

      expect(record).toMatchObject({
        eventId: 'sec-evt-1',
        eventType: 'KEY_COMPROMISE',
        targetAddress: USER,
        scope: 'all_sessions',
        previousEpoch: 0,
        newEpoch: 1,
        status: 'invalidated',
      });

      await expect(
        sessions.assertActive({ sub: USER, sv: issued.sessionVersion, jti: issued.jti }),
      ).rejects.toBeInstanceOf(UnauthorizedException);

      // Re-authentication after rotation succeeds at epoch 1
      const fresh = await sessions.issue(USER);
      expect(fresh.sessionVersion).toBe(1);
      await expect(
        sessions.assertActive({ sub: USER, sv: fresh.sessionVersion, jti: fresh.jti }),
      ).resolves.toBeUndefined();

      const history = sessions.getSecurityInvalidationHistory(USER, { walletAddress: USER });
      expect(history).toHaveLength(1);
      expect(history[0].eventId).toBe('sec-evt-1');
    });

    it('supports targeted single_session invalidation without revoking sibling devices', async () => {
      const deviceA = await sessions.issue(USER);
      const deviceB = await sessions.issue(USER);

      const record = await sessions.invalidateOnSecurityEvent(
        {
          eventId: 'sec-evt-single-1',
          eventType: 'SUSPICIOUS_ACTIVITY',
          targetAddress: USER,
          scope: 'single_session',
          jti: deviceA.jti,
          reason: 'Anomalous IP session',
        },
        { walletAddress: USER },
      );

      expect(record.scope).toBe('single_session');
      expect(record.revokedJti).toBe(deviceA.jti);
      expect(record.newEpoch).toBe(0);

      await expect(
        sessions.assertActive({ sub: USER, sv: deviceA.sessionVersion, jti: deviceA.jti }),
      ).rejects.toThrow('revoked');
      await expect(
        sessions.assertActive({ sub: USER, sv: deviceB.sessionVersion, jti: deviceB.jti }),
      ).resolves.toBeUndefined();
    });

    it('automatically invalidates all sessions when a revoked refresh token is reused in AuthService', async () => {
      const jwt = {
        sign: jest.fn(() => 'signed-jwt'),
        verify: jest.fn().mockReturnValue({
          sub: USER,
          kycStatus: 'verified',
          tokenType: 'refresh',
          sv: 0,
          jti: 'stolen-jti',
        }),
      };

      const authService = new AuthService(
        jwt as never,
        { getStatus: jest.fn(async () => 'verified') } as never,
        { isValidPublicKey: () => true, getNetworkPassphrase: () => 'Test' } as never,
        redis as never,
        {
          getJwtExpiry: () => '15m',
          getJwtRefreshExpiry: () => '7d',
          getJwtRefreshSecret: () => 'refresh-secret',
        } as never,
        new RbacService(),
        sessions,
      );

      const sibling = await sessions.issue(USER);
      await sessions.revokeToken('stolen-jti');

      await expect(authService.refreshToken('replayed-refresh-token')).rejects.toBeInstanceOf(
        UnauthorizedException,
      );

      // Sibling session is now invalidated by automatic REFRESH_TOKEN_REUSE escalation
      await expect(
        sessions.assertActive({ sub: USER, sv: sibling.sessionVersion, jti: sibling.jti }),
      ).rejects.toThrow('stale');

      const history = sessions.getSecurityInvalidationHistory(USER, {
        walletAddress: ADMIN,
        roles: [Role.MAINTAINER],
      });
      expect(history).toContainEqual(
        expect.objectContaining({ eventType: 'REFRESH_TOKEN_REUSE' }),
      );
    });

    it('automatically invalidates active sessions when AuthController.updateKyc rejects or expires KYC', async () => {
      const kycService = {
        transitionStatus: jest.fn().mockResolvedValue({
          record: { address: USER, status: KycStatus.REJECTED },
          entry: { id: 'kyc-audit-88', toStatus: KycStatus.REJECTED },
          isNew: true,
        }),
      };
      const controller = new AuthController({} as never, kycService as never, sessions);
      const active = await sessions.issue(USER);

      await controller.updateKyc(
        USER,
        { status: KycStatus.REJECTED, reason: 'Sanctions screening hit' },
        { user: { walletAddress: ADMIN, roles: [Role.MAINTAINER] } } as any,
      );

      await expect(
        sessions.assertActive({ sub: USER, sv: active.sessionVersion, jti: active.jti }),
      ).rejects.toThrow('stale');
    });
  });

  describe('failure paths', () => {
    it('fails closed with ServiceUnavailableException when Redis is down without consuming eventId', async () => {
      failing = true;
      await expect(
        sessions.invalidateOnSecurityEvent(
          {
            eventId: 'sec-outage-1',
            eventType: 'ADMIN_LOCKOUT',
            targetAddress: USER,
          },
          { walletAddress: ADMIN, roles: [Role.MAINTAINER] },
        ),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);

      // Recovery retry with the same eventId succeeds and executes revocation
      failing = false;
      const recovered = await sessions.invalidateOnSecurityEvent(
        {
          eventId: 'sec-outage-1',
          eventType: 'ADMIN_LOCKOUT',
          targetAddress: USER,
        },
        { walletAddress: ADMIN, roles: [Role.MAINTAINER] },
      );
      expect(recovered.status).toBe('invalidated');
      expect(recovered.newEpoch).toBe(1);
    });

    it('rejects malformed security event inputs with BadRequestException', async () => {
      const adminActor = { walletAddress: ADMIN, roles: [Role.MAINTAINER] };

      await expect(
        sessions.invalidateOnSecurityEvent(
          { eventId: '', eventType: 'KEY_COMPROMISE', targetAddress: USER },
          adminActor,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      await expect(
        sessions.invalidateOnSecurityEvent(
          { eventId: 'e1', eventType: 'UNKNOWN_EVENT' as any, targetAddress: USER },
          adminActor,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      await expect(
        sessions.invalidateOnSecurityEvent(
          {
            eventId: 'e2',
            eventType: 'SUSPICIOUS_ACTIVITY',
            targetAddress: USER,
            scope: 'single_session',
          },
          adminActor,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('isolates per-item failures during batch security-event invalidation', async () => {
      const adminActor = { walletAddress: ADMIN, roles: [Role.MAINTAINER] };
      const batch: SecurityEventInvalidationInput[] = [
        { eventId: 'b-1', eventType: 'SANCTIONS_MATCH', targetAddress: USER },
        { eventId: '', eventType: 'SANCTIONS_MATCH', targetAddress: OTHER }, // invalid
        { eventId: 'b-1', eventType: 'SANCTIONS_MATCH', targetAddress: USER }, // duplicate
      ];

      const result = await sessions.invalidateSessionsForSecurityEvents(batch, adminActor);
      expect(result.succeeded).toHaveLength(1);
      expect(result.deduplicated).toHaveLength(1);
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0].retryable).toBe(false);
    });
  });

  describe('retry paths', () => {
    it('deduplicates replayed eventIds without bumping epoch again so post-rotation logins survive', async () => {
      const adminActor = { walletAddress: ADMIN, roles: [Role.MAINTAINER] };

      const first = await sessions.invalidateOnSecurityEvent(
        { eventId: 'evt-rotate-1', eventType: 'KEY_COMPROMISE', targetAddress: USER },
        adminActor,
      );
      expect(first.status).toBe('invalidated');
      expect(first.newEpoch).toBe(1);

      // User rotates keypair and logs in at epoch 1
      const freshSession = await sessions.issue(USER);
      expect(freshSession.sessionVersion).toBe(1);

      // Duplicate webhook / event-bus retry arrives with same eventId
      const replay = await sessions.invalidateOnSecurityEvent(
        { eventId: 'evt-rotate-1', eventType: 'KEY_COMPROMISE', targetAddress: USER },
        adminActor,
      );
      expect(replay.status).toBe('deduplicated');
      expect(replay.newEpoch).toBe(1);

      // Fresh post-rotation session remains active!
      await expect(
        sessions.assertActive({
          sub: USER,
          sv: freshSession.sessionVersion,
          jti: freshSession.jti,
        }),
      ).resolves.toBeUndefined();

      // Reusing the same eventId for a DIFFERENT wallet must be rejected (no cross-wallet leak)
      await expect(
        sessions.invalidateOnSecurityEvent(
          { eventId: 'evt-rotate-1', eventType: 'KEY_COMPROMISE', targetAddress: OTHER },
          adminActor,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('mirrors invalidation locally in fail-open mode during Redis outage', async () => {
      sessions.setFailOpen(true);
      failing = true;

      const record = await sessions.invalidateOnSecurityEvent(
        { eventId: 'evt-failopen-1', eventType: 'KEY_COMPROMISE', targetAddress: USER },
        { walletAddress: USER },
      );
      expect(record.status).toBe('invalidated');
      expect(record.newEpoch).toBe(1);

      // Local mirror still enforces epoch 1 even while Redis remains down
      await expect(sessions.assertActive({ sub: USER, sv: 0 })).rejects.toThrow('stale');
      await expect(sessions.assertActive({ sub: USER, sv: 1 })).resolves.toBeUndefined();
    });
  });

  describe('authorization paths', () => {
    it('enforces self-service vs privileged authorization rules accurately', () => {
      // Wallet owner may self-trigger KEY_COMPROMISE and SUSPICIOUS_ACTIVITY on own address
      expect(canTriggerSecurityInvalidation({ walletAddress: USER }, USER, 'KEY_COMPROMISE')).toBe(true);
      expect(canTriggerSecurityInvalidation({ walletAddress: USER }, USER, 'SUSPICIOUS_ACTIVITY')).toBe(true);

      // Wallet owner may NOT self-trigger administrative/compliance events
      expect(canTriggerSecurityInvalidation({ walletAddress: USER }, USER, 'ADMIN_LOCKOUT')).toBe(false);
      expect(canTriggerSecurityInvalidation({ walletAddress: USER }, USER, 'ROLE_CHANGE')).toBe(false);

      // Stranger is always denied
      expect(canTriggerSecurityInvalidation({ walletAddress: OTHER }, USER, 'KEY_COMPROMISE')).toBe(false);

      // Privileged roles & permissions can trigger any event on any target
      expect(
        canTriggerSecurityInvalidation(
          { walletAddress: ADMIN, roles: [Role.MAINTAINER] },
          USER,
          'ADMIN_LOCKOUT',
        ),
      ).toBe(true);
      expect(
        canTriggerSecurityInvalidation(
          { walletAddress: ADMIN, permissions: [Permission.MANAGE_INCIDENTS] },
          USER,
          'SANCTIONS_MATCH',
        ),
      ).toBe(true);
    });

    it('rejects unauthorized security-event invalidation and history reads with ForbiddenException and no side effects', async () => {
      await expect(
        sessions.invalidateOnSecurityEvent(
          { eventId: 'evt-forbid-1', eventType: 'KEY_COMPROMISE', targetAddress: USER },
          { walletAddress: OTHER },
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(store.size).toBe(0);

      await expect(
        sessions.invalidateOnSecurityEvent(
          { eventId: 'evt-forbid-2', eventType: 'ROLE_CHANGE', targetAddress: USER },
          { walletAddress: USER },
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(store.size).toBe(0);

      expect(() =>
        sessions.getSecurityInvalidationHistory(USER, { walletAddress: OTHER }),
      ).toThrow(ForbiddenException);
    });
  });
});

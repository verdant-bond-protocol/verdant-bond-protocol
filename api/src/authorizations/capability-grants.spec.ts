import { Controller, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthorizationService } from './authorization.service';
import { AuthorizationError, MAX_SENSITIVE_GRANT_TTL_MS } from './authorization.interface';
import { CapabilityGuard, RequireCapability, resolveCapabilityScope } from './capability.guard';

/** Expiring capability grants for sensitive actions (#660). */

const GRANTOR = 'GGRANTOR000000000000000000000000000000000000000000000';
const SUBJECT = 'GSUBJECT0000000000000000000000000000000000000000000000';
const STRANGER = 'GSTRANGER000000000000000000000000000000000000000000000';
const MINUTE = 60 * 1000;
const NOW = Date.UTC(2026, 0, 1);

@Controller('bonds')
class SensitiveController {
  @RequireCapability('bond:redeem:{bondId}')
  redeem() {
    return 'redeemed';
  }

  open() {
    return 'no capability needed';
  }
}

function contextFor(handler: keyof SensitiveController, request: Record<string, unknown>) {
  return {
    getHandler: () => SensitiveController.prototype[handler],
    getClass: () => SensitiveController,
    switchToHttp: () => ({ getRequest: () => request }),
  } as any;
}

function forbiddenCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof ForbiddenException) return (error.getResponse() as any).code;
    throw error;
  }
  return undefined;
}

describe('sensitive capability grants (#660)', () => {
  let service: AuthorizationService;

  beforeEach(() => {
    service = new AuthorizationService();
  });

  describe('normal path', () => {
    it('a sensitive grant authorizes its exact scope until it expires', () => {
      const grant = service.grant(SUBJECT, 'bond:redeem:7', GRANTOR, 15 * MINUTE, NOW, { sensitive: true });
      expect(grant.sensitive).toBe(true);
      expect(service.checkCapability(SUBJECT, 'bond:redeem:7', NOW)).toMatchObject({ allowed: true, reason: 'active' });
      expect(service.checkCapability(SUBJECT, 'bond:redeem:8', NOW)).toEqual({ allowed: false, reason: 'missing' });
      expect(service.checkCapability(SUBJECT, 'bond:redeem:7', NOW + 15 * MINUTE)).toMatchObject({
        allowed: false,
        reason: 'expired',
      });
    });

    it('grants created without the flag keep their old behaviour (no cap, subject may renew)', () => {
      const grant = service.grant(SUBJECT, 'covenant:report', GRANTOR, 30 * 24 * 60 * MINUTE, NOW);
      expect(grant.sensitive).toBe(false);
      expect(service.renew(grant.id, SUBJECT, 30 * 24 * 60 * MINUTE, NOW).sensitive).toBe(false);
    });
  });

  describe('failure path', () => {
    it('refuses a sensitive grant longer than the cap', () => {
      expect(() =>
        service.grant(SUBJECT, 'bond:redeem:7', GRANTOR, MAX_SENSITIVE_GRANT_TTL_MS + 1, NOW, { sensitive: true }),
      ).toThrow(expect.objectContaining({ code: 'invalid_expiry' }));
      expect(service.listForSubject(SUBJECT, { now: NOW, includeInactive: true })).toEqual([]);
    });

    it('refuses a renewal that would exceed the cap, leaving the original untouched', () => {
      const grant = service.grant(SUBJECT, 'bond:redeem:7', GRANTOR, 10 * MINUTE, NOW, { sensitive: true });
      expect(() => service.renew(grant.id, GRANTOR, 2 * MAX_SENSITIVE_GRANT_TTL_MS, NOW)).toThrow(AuthorizationError);
      expect(service.get(grant.id).renewedById).toBeNull();
      expect(service.isActive(grant.id, NOW)).toBe(true);
    });
  });

  describe('retry path', () => {
    it('an expired sensitive capability can be renewed by its grantor; the renewal stays sensitive and capped', () => {
      const grant = service.grant(SUBJECT, 'bond:redeem:7', GRANTOR, 10 * MINUTE, NOW, { sensitive: true });
      const later = NOW + 20 * MINUTE;
      expect(service.checkCapability(SUBJECT, 'bond:redeem:7', later).allowed).toBe(false);
      const renewed = service.renew(grant.id, GRANTOR, 10 * MINUTE, later);
      expect(renewed.sensitive).toBe(true);
      expect(service.checkCapability(SUBJECT, 'bond:redeem:7', later)).toMatchObject({ allowed: true });
    });

    it('a second renewal through the superseded record is refused (no double extension)', () => {
      const grant = service.grant(SUBJECT, 'bond:redeem:7', GRANTOR, 10 * MINUTE, NOW, { sensitive: true });
      service.renew(grant.id, GRANTOR, 10 * MINUTE, NOW);
      expect(() => service.renew(grant.id, GRANTOR, 10 * MINUTE, NOW)).toThrow(
        expect.objectContaining({ code: 'not_active' }),
      );
    });
  });

  describe('authorization path', () => {
    it('nobody can grant a sensitive capability to themselves', () => {
      expect(() =>
        service.grant(GRANTOR, 'bond:redeem:7', GRANTOR, 10 * MINUTE, NOW, { sensitive: true }),
      ).toThrow(expect.objectContaining({ code: 'unauthorized_actor' }));
    });

    it('the subject cannot extend their own sensitive capability; a stranger cannot either', () => {
      const grant = service.grant(SUBJECT, 'bond:redeem:7', GRANTOR, 10 * MINUTE, NOW, { sensitive: true });
      expect(() => service.renew(grant.id, SUBJECT, 10 * MINUTE, NOW)).toThrow(
        expect.objectContaining({ code: 'unauthorized_actor' }),
      );
      expect(() => service.renew(grant.id, STRANGER, 10 * MINUTE, NOW)).toThrow(
        expect.objectContaining({ code: 'unauthorized_actor' }),
      );
    });

    it('a revoked capability reports revoked, even if a renewal was attempted after', () => {
      const grant = service.grant(SUBJECT, 'bond:redeem:7', GRANTOR, 10 * MINUTE, NOW, { sensitive: true });
      service.revoke(grant.id, GRANTOR, NOW);
      expect(() => service.renew(grant.id, GRANTOR, 10 * MINUTE, NOW)).toThrow(AuthorizationError);
      expect(service.checkCapability(SUBJECT, 'bond:redeem:7', NOW)).toMatchObject({ allowed: false, reason: 'revoked' });
    });
  });
});

describe('CapabilityGuard (#660)', () => {
  let service: AuthorizationService;
  let guard: CapabilityGuard;

  beforeEach(() => {
    service = new AuthorizationService();
    guard = new CapabilityGuard(new Reflector(), service);
  });

  const request = (overrides: Record<string, unknown> = {}) => ({
    user: { walletAddress: SUBJECT },
    params: { bondId: '7' },
    ...overrides,
  });

  it('lets routes without @RequireCapability through untouched', () => {
    expect(guard.canActivate(contextFor('open', { params: {} }))).toBe(true);
  });

  it('allows a live grant for the scope filled from route params, and records which grant', () => {
    const grant = service.grant(SUBJECT, 'bond:redeem:7', GRANTOR, 10 * MINUTE, Date.now(), { sensitive: true });
    const req = request();
    expect(guard.canActivate(contextFor('redeem', req))).toBe(true);
    expect((req as any).capabilityGrantId).toBe(grant.id);
  });

  it('a grant for one bond does not open another', () => {
    service.grant(SUBJECT, 'bond:redeem:7', GRANTOR, 10 * MINUTE, Date.now(), { sensitive: true });
    expect(forbiddenCode(() => guard.canActivate(contextFor('redeem', request({ params: { bondId: '8' } }))))).toBe(
      'CAPABILITY_REQUIRED',
    );
  });

  it('says expired for a lapsed grant and revoked for a revoked one', () => {
    service.grant(SUBJECT, 'bond:redeem:7', GRANTOR, MINUTE, Date.now() - 2 * MINUTE, { sensitive: true });
    expect(forbiddenCode(() => guard.canActivate(contextFor('redeem', request())))).toBe('CAPABILITY_EXPIRED');

    const live = service.grant(SUBJECT, 'bond:redeem:9', GRANTOR, 10 * MINUTE, Date.now(), { sensitive: true });
    service.revoke(live.id, GRANTOR);
    expect(
      forbiddenCode(() => guard.canActivate(contextFor('redeem', request({ params: { bondId: '9' } })))),
    ).toBe('CAPABILITY_REVOKED');
  });

  it('re-checks on every request: the same retried request is refused once the grant is revoked', () => {
    const grant = service.grant(SUBJECT, 'bond:redeem:7', GRANTOR, 10 * MINUTE, Date.now(), { sensitive: true });
    expect(guard.canActivate(contextFor('redeem', request()))).toBe(true);
    service.revoke(grant.id, GRANTOR);
    expect(forbiddenCode(() => guard.canActivate(contextFor('redeem', request())))).toBe('CAPABILITY_REVOKED');
  });

  it('rejects an unauthenticated request with 401, and an unresolvable scope with 403', () => {
    expect(() => guard.canActivate(contextFor('redeem', { params: { bondId: '7' } }))).toThrow(UnauthorizedException);
    expect(forbiddenCode(() => guard.canActivate(contextFor('redeem', request({ params: {} }))))).toBe(
      'CAPABILITY_REQUIRED',
    );
  });

  it('resolveCapabilityScope fills placeholders and refuses partial scopes', () => {
    expect(resolveCapabilityScope('bond:redeem:{bondId}', { bondId: '7' })).toBe('bond:redeem:7');
    expect(resolveCapabilityScope('bond:{bondId}:{action}', { bondId: '7' })).toBeNull();
    expect(resolveCapabilityScope('treasury:sweep')).toBe('treasury:sweep');
  });
});

import { ForbiddenException } from '@nestjs/common';
import {
  ProjectionReplayService,
  type VersionedDomainEvent,
} from './projection-replay.service';

interface BondSummary {
  totalIssued: number;
  currency: string;
}

describe('ProjectionReplayService (#714)', () => {
  it('upcasts older event versions and replays deterministically in sequence order', () => {
    const svc = new ProjectionReplayService<BondSummary>();
    svc.registerUpcaster('BondIssued', 1, (ev) => ({
      ...ev,
      version: 2,
      payload: { ...ev.payload, currency: 'USDC' },
    }));

    const events: VersionedDomainEvent[] = [
      { id: 'e2', sequence: 2, version: 2, type: 'BondIssued', payload: { amount: 250, currency: 'USDC' } },
      { id: 'e1', sequence: 1, version: 1, type: 'BondIssued', payload: { amount: 100 } },
    ];

    const result = svc.replay(
      events,
      { totalIssued: 0, currency: 'USDC' },
      (state, ev) => ({
        totalIssued: state.totalIssued + Number(ev.payload.amount),
        currency: String(ev.payload.currency),
      }),
      2,
      { userId: 'admin-1', roles: ['admin'] },
    );

    expect(result).toEqual({
      projectionVersion: 2,
      lastSequence: 2,
      state: { totalIssued: 350, currency: 'USDC' },
    });
  });

  it('rolls back to previous snapshot when replay fails on a missing upcaster', () => {
    const svc = new ProjectionReplayService<BondSummary>();
    const snapshot = {
      projectionVersion: 1,
      lastSequence: 1,
      state: { totalIssued: 100, currency: 'USDC' },
    };

    const events: VersionedDomainEvent[] = [
      { id: 'e1', sequence: 1, version: 1, type: 'BondIssued', payload: { amount: 100 } },
      { id: 'e2', sequence: 2, version: 1, type: 'UnknownEvent', payload: {} },
    ];

    const result = svc.replay(
      events,
      { totalIssued: 0, currency: 'USDC' },
      (s) => s,
      2,
      { userId: 'admin-1', roles: ['admin'] },
      snapshot,
    );

    expect(result).toEqual(snapshot);
  });

  it('rejects non-admin replay attempts', () => {
    const svc = new ProjectionReplayService<BondSummary>();
    expect(() =>
      svc.replay([], { totalIssued: 0, currency: 'USDC' }, (s) => s, 1, {
        userId: 'user-1',
        roles: ['investor'],
      }),
    ).toThrow(ForbiddenException);
  });
});

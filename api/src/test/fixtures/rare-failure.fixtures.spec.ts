import { StrKey } from '@stellar/stellar-sdk';
import {
  ALL_RARE_FAILURE_KINDS,
  RareFailureFixtureError,
  generateRareFailureAtIndex,
  generateRareFailureStream,
  generateRareFailureSuite,
  rareFailureFixtures,
  verifyFixtureReplayDeterminism,
} from './rare-failure.fixtures';

describe('rare failure fixtures', () => {
  it('is deterministic and covers each rare failure class', () => {
    expect(rareFailureFixtures(99)).toEqual(rareFailureFixtures(99));
    expect(rareFailureFixtures(99).map((fixture) => fixture.kind)).toEqual([
      'timeout',
      'partial_write',
      'retry_exhausted',
    ]);
  });

  describe('extended rare-failure fixture generators (#723)', () => {
    it('normal path: generates deterministic Stellar/Soroban scenarios with valid payloads and recovery policies', () => {
      const suite = generateRareFailureSuite({
        seed: 2026,
        callerRole: 'MAINTAINER',
      });

      expect(suite.count).toBe(ALL_RARE_FAILURE_KINDS.length);
      expect(suite.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(Object.keys(suite.summaryByKind).sort()).toEqual([...ALL_RARE_FAILURE_KINDS].sort());

      const timeout = suite.fixtures.find((f) => f.kind === 'timeout')!;
      expect(timeout.httpStatus).toBe(504);
      expect(timeout.retryPolicy.preserveEnvelope).toBe(true);
      expect(timeout.recovery.strategy).toBe('RESUBMIT_SAME_ENVELOPE');

      const badSeq = suite.fixtures.find((f) => f.kind === 'tx_bad_seq')!;
      expect(badSeq.retryPolicy.requiresSequenceRefresh).toBe(true);
      expect(badSeq.retryPolicy.preserveEnvelope).toBe(false);

      const ttlArchived = suite.fixtures.find((f) => f.kind === 'soroban_ttl_archived')!;
      expect(ttlArchived.retryPolicy.requiresResimulation).toBe(true);
      expect(ttlArchived.recovery.strategy).toBe('RESTORE_FOOTPRINT_AND_RESIMULATE');

      for (const fixture of suite.fixtures) {
        expect(StrKey.isValidEd25519PublicKey(fixture.payload.stellarAddress)).toBe(true);
        expect(fixture.payload.ipfsCid).toMatch(/^Qm[1-9A-HJ-NP-Za-km-z]{44}$/);
        expect(BigInt(fixture.payload.amountStroops)).toBeGreaterThan(BigInt(0));
      }
    });

    it('streams lazily in O(1) space and matches O(1) random-access index reproduction', () => {
      const streamed = Array.from(
        generateRareFailureStream({ seed: 42, count: 5, kinds: ['tx_bad_seq', 'stale_footprint'] }),
      );
      expect(streamed).toHaveLength(5);
      expect(streamed[3]).toEqual(generateRareFailureAtIndex(42, 3, 'stale_footprint'));
    });

    it('retry path: verifies deterministic replay digest across repeated runs', () => {
      const check = verifyFixtureReplayDeterminism({ seed: 777, count: 24 });
      expect(check.deterministic).toBe(true);
      expect(check.count).toBe(24);
      expect(check.digest).toMatch(/^[0-9a-f]{64}$/);
    });

    it('authorization path: allows MAINTAINER/ADMIN/CI_TEST_RUNNER and rejects unauthorized roles', () => {
      expect(() =>
        generateRareFailureSuite({ seed: 1, count: 3, callerRole: 'CI_TEST_RUNNER' }),
      ).not.toThrow();

      expect(() =>
        generateRareFailureSuite({ seed: 1, count: 3, callerRole: 'INVESTOR' }),
      ).toThrow(RareFailureFixtureError);

      const authRevoked = generateRareFailureAtIndex(1, 0, 'authorization_revoked_mid_flight');
      expect(authRevoked.authorization.allowed).toBe(false);
      expect(authRevoked.retryPolicy.retryable).toBe(false);
      expect(authRevoked.retryPolicy.requiresReauth).toBe(true);
    });

    it('failure path: rejects non-integer seeds, out-of-bounds counts, and unsupported kinds', () => {
      expect(() => generateRareFailureSuite({ seed: 1.5 })).toThrow(RareFailureFixtureError);
      expect(() => generateRareFailureSuite({ count: -1 })).toThrow(RareFailureFixtureError);
      expect(() => generateRareFailureSuite({ count: 100_000 })).toThrow(RareFailureFixtureError);
      expect(() =>
        generateRareFailureSuite({ kinds: ['unknown_failure' as any] }),
      ).toThrow(RareFailureFixtureError);
    });
  });
});

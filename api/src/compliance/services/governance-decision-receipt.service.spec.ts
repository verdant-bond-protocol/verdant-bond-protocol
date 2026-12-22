import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import {
  GovernanceDecisionReceiptService,
  GovernanceDecisionRequest,
} from './governance-decision-receipt.service';

describe('GovernanceDecisionReceiptService (#780)', () => {
  let service: GovernanceDecisionReceiptService;

  const validRequest = (
    overrides: Partial<GovernanceDecisionRequest> = {},
  ): GovernanceDecisionRequest => ({
    proposalId: 'prop-2026-001',
    outcome: 'approved',
    actor: 'gov-admin-1',
    actorRoles: ['governance_admin'],
    tally: {
      forVotes: 700,
      againstVotes: 200,
      abstainVotes: 100,
      totalVotesCast: 1000,
      quorumRequired: 600,
      eligibleVotingPower: 2000,
    },
    reason: 'Approved coupon reserve floor update',
    idempotencyKey: 'idem-prop-2026-001-approve',
    ...overrides,
  });

  beforeEach(() => {
    service = new GovernanceDecisionReceiptService();
  });

  describe('normal path', () => {
    it('issues and verifies an Ed25519-signed governance decision receipt', () => {
      const receipt = service.issueDecisionReceipt(validRequest());

      expect(receipt.algorithm).toBe('Ed25519');
      expect(receipt.replayed).toBe(false);
      expect(receipt.payload.proposalId).toBe('prop-2026-001');
      expect(receipt.payload.outcome).toBe('approved');
      expect(receipt.payload.quorumMet).toBe(true);
      expect(receipt.payloadHash).toMatch(/^[a-f0-9]{64}$/);
      expect(receipt.signature.length).toBeGreaterThan(20);

      const verified = service.verifyDecisionReceipt(receipt);
      expect(verified).toEqual({
        valid: true,
        receiptId: receipt.payload.receiptId,
        proposalId: 'prop-2026-001',
      });

      expect(service.getReceiptById(receipt.payload.receiptId)).toEqual(receipt);
    });

    it('allows rejected or emergency_paused outcomes without quorum', () => {
      const receipt = service.issueDecisionReceipt(
        validRequest({
          outcome: 'rejected',
          idempotencyKey: 'idem-reject-1',
          tally: {
            forVotes: 100,
            againstVotes: 300,
            abstainVotes: 0,
            totalVotesCast: 400,
            quorumRequired: 600,
            eligibleVotingPower: 2000,
          },
        }),
      );

      expect(receipt.payload.quorumMet).toBe(false);
      expect(service.verifyDecisionReceipt(receipt).valid).toBe(true);
    });
  });

  describe('failure paths', () => {
    it('rejects broken vote-tally and principal/voting-power invariants', () => {
      // Sum mismatch
      expect(() =>
        service.issueDecisionReceipt(
          validRequest({
            tally: {
              forVotes: 700,
              againstVotes: 200,
              abstainVotes: 100,
              totalVotesCast: 999,
              quorumRequired: 600,
              eligibleVotingPower: 2000,
            },
          }),
        ),
      ).toThrow(BadRequestException);

      // Cast exceeds eligible voting power
      expect(() =>
        service.issueDecisionReceipt(
          validRequest({
            tally: {
              forVotes: 1500,
              againstVotes: 600,
              abstainVotes: 0,
              totalVotesCast: 2100,
              quorumRequired: 600,
              eligibleVotingPower: 2000,
            },
          }),
        ),
      ).toThrow(BadRequestException);

      // Approved without quorum
      expect(() =>
        service.issueDecisionReceipt(
          validRequest({
            outcome: 'approved',
            tally: {
              forVotes: 400,
              againstVotes: 100,
              abstainVotes: 0,
              totalVotesCast: 500,
              quorumRequired: 600,
              eligibleVotingPower: 2000,
            },
          }),
        ),
      ).toThrow(BadRequestException);

      // Approved without majority
      expect(() =>
        service.issueDecisionReceipt(
          validRequest({
            outcome: 'executed',
            tally: {
              forVotes: 300,
              againstVotes: 400,
              abstainVotes: 100,
              totalVotesCast: 800,
              quorumRequired: 600,
              eligibleVotingPower: 2000,
            },
          }),
        ),
      ).toThrow(BadRequestException);
    });

    it('detects tampered payload, tampered signature, and unknown signing keys', () => {
      const receipt = service.issueDecisionReceipt(validRequest());

      // Tampered payload
      const tamperedPayload = {
        ...receipt,
        payload: { ...receipt.payload, outcome: 'rejected' as const },
      };
      expect(service.verifyDecisionReceipt(tamperedPayload)).toMatchObject({
        valid: false,
        reason: 'payload_hash_mismatch',
      });

      // Tampered signature
      const tamperedSig = {
        ...receipt,
        signature: Buffer.from('corrupted-signature').toString('base64'),
      };
      expect(service.verifyDecisionReceipt(tamperedSig)).toMatchObject({
        valid: false,
        reason: 'signature_invalid',
      });

      // Unknown key (another service instance)
      const otherService = new GovernanceDecisionReceiptService();
      expect(otherService.verifyDecisionReceipt(receipt)).toMatchObject({
        valid: false,
        reason: 'unknown_key',
      });
    });
  });

  describe('retry and idempotency paths', () => {
    it('replays the exact signed receipt on identical retry without duplicating', () => {
      const req = validRequest();
      const first = service.issueDecisionReceipt(req);
      const retry = service.issueDecisionReceipt(req);

      expect(first.replayed).toBe(false);
      expect(retry.replayed).toBe(true);
      expect(retry.payload.receiptId).toBe(first.payload.receiptId);
      expect(retry.signature).toBe(first.signature);
      expect(retry.payloadHash).toBe(first.payloadHash);
    });

    it('throws 409 Conflict if the same idempotencyKey is reused with a different payload', () => {
      service.issueDecisionReceipt(validRequest({ idempotencyKey: 'shared-key-1' }));

      expect(() =>
        service.issueDecisionReceipt(
          validRequest({
            idempotencyKey: 'shared-key-1',
            reason: 'Different rationale',
          }),
        ),
      ).toThrow(ConflictException);
    });
  });

  describe('authorization paths', () => {
    it('rejects unauthenticated actors and non-governance roles', () => {
      expect(() =>
        service.issueDecisionReceipt(validRequest({ actor: '' })),
      ).toThrow(ForbiddenException);

      expect(() =>
        service.issueDecisionReceipt(validRequest({ actorRoles: ['investor', 'auditor'] })),
      ).toThrow(ForbiddenException);
    });

    it('accepts admin and governance_admin roles', () => {
      const adminReceipt = service.issueDecisionReceipt(
        validRequest({ actorRoles: ['admin'], idempotencyKey: 'admin-key' }),
      );
      expect(service.verifyDecisionReceipt(adminReceipt).valid).toBe(true);
    });
  });
});

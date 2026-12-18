import {
  verifyDeploymentRollbackPlan,
  verifyDeploymentRollbackWithProbes,
  verifyRollback,
} from './deployment-verification.service';

const WASM_V1 = 'a'.repeat(64);
const WASM_V2 = 'b'.repeat(64);

describe('verifyRollback', () => {
  it('accepts an authorized rollback to the previous deployment', () => {
    expect(verifyRollback([
      { id: 'a', version: '1', status: 'deployed' },
      { id: 'b', version: '2', status: 'failed', rollbackTo: '1', authorizedBy: 'GADMIN' },
    ])).toEqual({ valid: true, errors: [] });
  });

  it.each([
    [{ id: 'b', version: '2', status: 'failed' as const }, 'rollback authorization is missing'],
    [{ id: 'b', version: '2', status: 'failed' as const, rollbackTo: '0', authorizedBy: 'GADMIN' }, 'rollback target does not match'],
  ])('rejects unsafe rollback plans', (failed, message) => {
    expect(verifyRollback([{ id: 'a', version: '1', status: 'deployed' }, failed]).errors.join(' ')).toContain(message);
  });

  describe('verifyDeploymentRollbackPlan (#725)', () => {
    it('normal path: validates Soroban Wasm continuity, schema compatibility, multisig quorum, and deterministic digest', () => {
      const steps = [
        { id: 'step-1', version: '1.0.0', status: 'deployed' as const, wasmHash: WASM_V1, schemaVersion: 1 },
        {
          id: 'step-2',
          version: '1.1.0',
          status: 'failed' as const,
          rollbackTo: '1.0.0',
          wasmHash: WASM_V2,
          rollbackWasmHash: WASM_V1,
          schemaVersion: 2,
          schemaBackwardCompatible: true,
          authorizedBy: 'GADMIN1',
          approvers: ['GADMIN1', 'GADMIN2', 'GADMIN3'],
        },
      ];
      const options = {
        authorizedOperators: ['GADMIN1', 'GADMIN2', 'GADMIN3', 'GADMIN4', 'GADMIN5'],
        availableWasmHashes: [WASM_V1, WASM_V2],
        minRequiredApprovals: 3,
      };

      const first = verifyDeploymentRollbackPlan(steps, options);
      const retry = verifyDeploymentRollbackPlan(steps, options);

      expect(first.valid).toBe(true);
      expect(first.isReadOnly).toBe(true);
      expect(first.rollbackCount).toBe(1);
      expect(first.planDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(retry.planDigest).toBe(first.planDigest);

      // Multi-step timeline: deployed -> failed -> rolled_back targeting last deployed release
      const chained = verifyDeploymentRollbackPlan(
        [
          ...steps,
          {
            id: 'step-3',
            version: '1.1.0',
            status: 'rolled_back',
            rollbackTo: '1.0.0',
            rollbackWasmHash: WASM_V1,
            schemaVersion: 2,
            schemaBackwardCompatible: true,
            authorizedBy: 'GADMIN1',
            approvers: ['GADMIN1', 'GADMIN2', 'GADMIN3'],
          },
        ],
        options,
      );
      expect(chained.valid).toBe(true);
      expect(chained.rollbackCount).toBe(2);
    });

    it('authorization path: rejects unauthorized operators and insufficient governance quorum', () => {
      const report = verifyDeploymentRollbackPlan(
        [
          { id: 's1', version: '1', status: 'deployed' },
          {
            id: 's2',
            version: '2',
            status: 'failed',
            rollbackTo: '1',
            authorizedBy: 'GROGUE',
            approvers: ['GROGUE', 'GADMIN1'],
          },
        ],
        { authorizedOperators: ['GADMIN1', 'GADMIN2', 'GADMIN3'], minRequiredApprovals: 3 },
      );

      expect(report.valid).toBe(false);
      expect(report.issues.map((i) => i.code)).toEqual(
        expect.arrayContaining(['UNAUTHORIZED_OPERATOR', 'INSUFFICIENT_APPROVALS']),
      );
    });

    it('failure path: rejects empty plans, self-rollback, Wasm mismatch, unuploaded Wasm, and incompatible schema', () => {
      expect(verifyDeploymentRollbackPlan([]).issues[0].code).toBe('EMPTY_PLAN');

      const report = verifyDeploymentRollbackPlan(
        [
          { id: 's1', version: '1.0.0', status: 'deployed', wasmHash: WASM_V1, schemaVersion: 1 },
          {
            id: 's2',
            version: '1.0.0',
            status: 'rolled_back',
            rollbackTo: '1.0.0',
            rollbackWasmHash: WASM_V2,
            schemaVersion: 2,
            authorizedBy: 'GADMIN1',
          },
        ],
        { availableWasmHashes: [WASM_V1] },
      );

      expect(report.valid).toBe(false);
      expect(report.issues.map((i) => i.code)).toEqual(
        expect.arrayContaining([
          'SELF_ROLLBACK_FORBIDDEN',
          'WASM_HASH_MISMATCH',
          'WASM_NOT_ON_LEDGER',
          'SCHEMA_INCOMPATIBLE',
        ]),
      );
    });

    it('retry path: retries transient Soroban ledger probes and marks persistent probe outage as retryable', async () => {
      const steps = [
        { id: 's1', version: '1', status: 'deployed' as const, wasmHash: WASM_V1 },
        {
          id: 's2',
          version: '2',
          status: 'failed' as const,
          rollbackTo: '1',
          rollbackWasmHash: WASM_V1,
          authorizedBy: 'GADMIN',
        },
      ];

      // Succeeds on 2nd attempt after transient 504 timeout
      let attempts = 0;
      const recovered = await verifyDeploymentRollbackWithProbes(steps, {
        maxProbeRetries: 2,
        isWasmHashOnLedger: async () => {
          attempts++;
          if (attempts === 1) throw new Error('504 Gateway Timeout');
          return true;
        },
      });
      expect(recovered.valid).toBe(true);
      expect(recovered.retryable).toBe(false);
      expect(attempts).toBe(2);

      // Exhausted transient outage marks report retryable without false corruption
      const transientFail = await verifyDeploymentRollbackWithProbes(steps, {
        maxProbeRetries: 1,
        isWasmHashOnLedger: async () => {
          throw new Error('Soroban RPC unavailable');
        },
      });
      expect(transientFail.valid).toBe(false);
      expect(transientFail.retryable).toBe(true);
      expect(transientFail.issues[0].code).toBe('TRANSIENT_PROBE_FAILURE');
    });
  });
});

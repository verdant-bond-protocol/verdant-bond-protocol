import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { REPAIR_EXIT, runRepairCli } from './repair-cli';
import { RepairCheckpointStore } from './repair-checkpoint.store';
import { RepairRunner } from './repair-runner';
import { OrphanRepairSnapshot, orphanRepairJob } from './orphan-repair.job';

describe('Resumable orphan-repair command with checkpoints (#653)', () => {
  let tmpDir: string;
  let stateDir: string;
  let snapshotFile: string;

  const sampleSnapshot: OrphanRepairSnapshot = {
    bonds: [{ id: 1, status: 'Active' }],
    holders: [
      { id: 'h-valid', bondId: 1, address: 'GVALID1', balance: '1000' },
      { id: 'h-orphan', bondId: 999, address: 'GORPHAN1', balance: '500' },
    ],
    claims: [
      { id: 'c-valid', bondId: 1, address: 'GVALID1', amount: '50' },
      { id: 'c-orphan-bond', bondId: 999, address: 'GORPHAN1', amount: '25' },
      { id: 'c-orphan-holder', bondId: 1, address: 'GMISSING', amount: '15' },
    ],
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-repair-'));
    stateDir = path.join(tmpDir, 'state');
    snapshotFile = path.join(tmpDir, 'snapshot.json');
    fs.writeFileSync(snapshotFile, JSON.stringify(sampleSnapshot, null, 2));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('runs dry-run plan and checkpointed apply preserving BigInt conservation', async () => {
    const planOut: string[] = [];
    const planCode = await runRepairCli(
      [
        'plan',
        '--job',
        'orphans:repair',
        '--file',
        snapshotFile,
        '--state-dir',
        stateDir,
        '--actor',
        'reader-1',
        '--permissions',
        'ops:read',
        '--json',
      ],
      { out: (l) => planOut.push(l), err: () => undefined },
    );

    expect(planCode).toBe(REPAIR_EXIT.OK);
    const planReport = JSON.parse(planOut.join('\n'));
    expect(planReport.mode).toBe('dry-run');
    expect(planReport.steps).toHaveLength(4);
    expect(JSON.parse(fs.readFileSync(snapshotFile, 'utf8')).holders).toHaveLength(2);

    const applyOut: string[] = [];
    const applyCode = await runRepairCli(
      [
        'apply',
        '--job',
        'orphans:repair',
        '--file',
        snapshotFile,
        '--state-dir',
        stateDir,
        '--confirm-plan',
        planReport.planDigest,
        '--actor',
        'op-1',
        '--permissions',
        'ops:repair',
        '--json',
      ],
      { out: (l) => applyOut.push(l), err: () => undefined },
    );

    expect(applyCode).toBe(REPAIR_EXIT.OK);
    const applyReport = JSON.parse(applyOut.join('\n'));
    expect(applyReport.status).toBe('completed');
    expect(applyReport.counters.applied).toBe(4);

    const repaired = JSON.parse(fs.readFileSync(snapshotFile, 'utf8')) as OrphanRepairSnapshot;
    expect(repaired.holders).toHaveLength(1);
    expect(repaired.claims).toHaveLength(1);
    expect(repaired.quarantinedOrphans?.holders).toHaveLength(1);
    expect(repaired.quarantinedOrphans?.claims).toHaveLength(2);
    expect(repaired.lastOrphanRepairAudit?.verified).toBe(true);
    expect(repaired.lastOrphanRepairAudit?.activeHolderBalanceTotal).toBe('1000');
    expect(repaired.lastOrphanRepairAudit?.quarantinedHolderBalanceTotal).toBe('500');
  });

  it('checkpoints mid-run interruption and resumes without duplicating quarantine', async () => {
    let calls = 0;
    const interruptOut: string[] = [];
    const interruptCode = await runRepairCli(
      [
        'apply',
        '--job',
        'orphans:repair',
        '--file',
        snapshotFile,
        '--state-dir',
        stateDir,
        '--actor',
        'op-1',
        '--permissions',
        'ops:repair',
        '--json',
      ],
      {
        out: (l) => interruptOut.push(l),
        err: () => undefined,
        shouldStop: () => ++calls > 2,
      },
    );

    expect(interruptCode).toBe(REPAIR_EXIT.INCOMPLETE);
    const partial = JSON.parse(interruptOut.join('\n'));
    expect(partial.status).toBe('incomplete');

    const statusOut: string[] = [];
    const statusCode = await runRepairCli(
      [
        'status',
        '--run',
        partial.runId,
        '--state-dir',
        stateDir,
        '--actor',
        'reader-1',
        '--permissions',
        'ops:read',
        '--json',
      ],
      { out: (l) => statusOut.push(l), err: () => undefined },
    );
    expect(statusCode).toBe(REPAIR_EXIT.OK);

    const resumeOut: string[] = [];
    const resumeCode = await runRepairCli(
      [
        'resume',
        '--job',
        'orphans:repair',
        '--run',
        partial.runId,
        '--file',
        snapshotFile,
        '--state-dir',
        stateDir,
        '--actor',
        'op-1',
        '--permissions',
        'ops:repair',
        '--json',
      ],
      { out: (l) => resumeOut.push(l), err: () => undefined },
    );

    expect(resumeCode).toBe(REPAIR_EXIT.OK);
    const resumed = JSON.parse(resumeOut.join('\n'));
    expect(resumed.status).toBe('completed');
    const finalSnapshot = JSON.parse(fs.readFileSync(snapshotFile, 'utf8')) as OrphanRepairSnapshot;
    expect(finalSnapshot.quarantinedOrphans?.holders).toHaveLength(1);
    expect(finalSnapshot.quarantinedOrphans?.claims).toHaveLength(2);
  });

  it('refuses unauthorized actors and mismatched plan digests, and rolls back cleanly', async () => {
    const errs: string[] = [];
    const refusedCode = await runRepairCli(
      [
        'apply',
        '--job',
        'orphans:repair',
        '--file',
        snapshotFile,
        '--state-dir',
        stateDir,
        '--actor',
        'reader-only',
        '--permissions',
        'ops:read',
      ],
      { out: () => undefined, err: (l) => errs.push(l) },
    );
    expect(refusedCode).toBe(REPAIR_EXIT.REFUSED);
    expect(errs[0]).toContain('ops:repair');

    const badDigestCode = await runRepairCli(
      [
        'apply',
        '--job',
        'orphans:repair',
        '--file',
        snapshotFile,
        '--state-dir',
        stateDir,
        '--confirm-plan',
        '0000000000000000',
        '--actor',
        'op-1',
        '--permissions',
        'ops:repair',
      ],
      { out: () => undefined, err: (l) => errs.push(l) },
    );
    expect(badDigestCode).toBe(REPAIR_EXIT.REFUSED);

    const runner = new RepairRunner(new RepairCheckpointStore(stateDir));
    const job = orphanRepairJob({ file: snapshotFile });
    const applied = await runner.apply(job, {
      actor: { id: 'op-1', permissions: ['ops:repair'] },
    });
    expect(applied.status).toBe('completed');

    const rollbackOut: string[] = [];
    const rollbackCode = await runRepairCli(
      [
        'rollback',
        '--job',
        'orphans:repair',
        '--run',
        applied.runId,
        '--file',
        snapshotFile,
        '--state-dir',
        stateDir,
        '--actor',
        'op-1',
        '--permissions',
        'ops:repair',
        '--json',
      ],
      { out: (l) => rollbackOut.push(l), err: () => undefined },
    );
    expect(rollbackCode).toBe(REPAIR_EXIT.OK);

    const restored = JSON.parse(fs.readFileSync(snapshotFile, 'utf8')) as OrphanRepairSnapshot;
    expect(restored.holders).toHaveLength(2);
    expect(restored.claims).toHaveLength(3);
    expect(restored.quarantinedOrphans).toBeUndefined();
  });
});

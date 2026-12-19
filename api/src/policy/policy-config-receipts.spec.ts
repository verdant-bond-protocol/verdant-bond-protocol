import { AuditService } from '../audit/audit.service';
import { AuditReceiptService } from '../audit/audit-receipt.service';
import { PolicyService } from './policy.service';
import {
  POLICY_CONFIG_ENTITY_ID,
  POLICY_CONFIG_ENTITY_TYPE,
  PolicyConfigChangeService,
} from './policy-config-change.service';

const ADMIN = 'GADMINPRINCIPAL';

describe('PolicyConfigChangeService signed receipts (#667)', () => {
  let audit: AuditService;
  let policy: PolicyService;
  let receipts: AuditReceiptService;
  let service: PolicyConfigChangeService;

  const recordFor = (recordId: string) =>
    audit.getEntityHistory(POLICY_CONFIG_ENTITY_TYPE, POLICY_CONFIG_ENTITY_ID).find((r) => r.recordId === recordId)!;
  const change = (changeId: string, updates: Record<string, unknown>) =>
    service.apply({ changeId, actor: ADMIN, reason: 'tighten limits', updates });

  beforeEach(() => {
    delete process.env.POLICY_CONFIG;
    delete process.env.AUDIT_RECEIPT_SIGNING_KEY;
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    audit = new AuditService();
    policy = new PolicyService({} as any);
    receipts = new AuditReceiptService(audit);
    service = new PolicyConfigChangeService(policy, audit, receipts);
  });

  afterEach(() => jest.restoreAllMocks());

  it('attaches a receipt that verifies against the recorded audit entry and the published key', async () => {
    const outcome = await change('chg-1', { maturityWarningDays: 14 });
    const { receipt, recordId, hash } = outcome.evidence!;

    expect(receipt).toMatchObject({ recordId, hash, signerPublicKey: receipts.publicKey, keyId: receipts.keyId });
    expect(receipts.verify(recordFor(recordId), receipt!, [receipts.publicKey]).ok).toBe(true);
  });

  it('a receipt does not verify against an edited entry or an untrusted key', async () => {
    const { receipt, recordId } = (await change('chg-1', { maturityWarningDays: 14 })).evidence!;
    const record = recordFor(recordId);

    const tampered = { ...record, after: { ...record.after, changedKeys: ['maxTotalHoldings'] } };
    expect(receipts.verify(tampered, receipt!).ok).toBe(false);

    const other = new AuditReceiptService(new AuditService());
    expect(receipts.verify(record, receipt!, [other.publicKey]).ok).toBe(false);
  });

  it('signs rollbacks too, each with its own receipt', async () => {
    const first = await change('chg-1', { maturityWarningDays: 14 });
    const undo = await service.rollback({ changeId: 'rb-1', actor: ADMIN, reason: 'revert', targetChangeId: 'chg-1' });

    expect(undo.evidence!.receipt!.recordId).not.toBe(first.evidence!.receipt!.recordId);
    expect(receipts.verify(recordFor(undo.evidence!.recordId), undo.evidence!.receipt!).ok).toBe(true);
  });

  it('a retry returns the original receipt instead of signing again', async () => {
    const issue = jest.spyOn(receipts, 'issue');
    const first = await change('chg-1', { maturityWarningDays: 14 });
    const retry = await change('chg-1', { maturityWarningDays: 14 });

    expect(retry.evidence!.receipt).toEqual(first.evidence!.receipt);
    expect(issue).toHaveBeenCalledTimes(1);
  });

  it('issues no receipt for a no-op change or a rejected one', async () => {
    const issue = jest.spyOn(receipts, 'issue');
    const noop = await change('chg-1', { maturityWarningDays: policy.getPolicyConfiguration().maturityWarningDays });
    expect(noop.evidence).toBeNull();
    await expect(change('chg-2', { notAKey: 1 })).rejects.toThrow();
    expect(issue).not.toHaveBeenCalled();
  });

  it('a signing failure leaves the receipt out but keeps the audited change', async () => {
    jest.spyOn(receipts, 'issue').mockImplementation(() => {
      throw new Error('key unavailable');
    });
    const outcome = await change('chg-1', { maturityWarningDays: 14 });

    expect(outcome.status).toBe('applied');
    expect(outcome.evidence).toMatchObject({ sequence: 1 });
    expect(outcome.evidence!.receipt).toBeUndefined();
    expect(policy.getPolicyConfiguration().maturityWarningDays).toBe(14);
  });

  it('works unchanged when no receipt service is wired', async () => {
    const plain = new PolicyConfigChangeService(policy, audit);
    const outcome = await plain.apply({ changeId: 'chg-1', actor: ADMIN, reason: 'r', updates: { maturityWarningDays: 14 } });
    expect(outcome.evidence).not.toHaveProperty('receipt');
  });
});

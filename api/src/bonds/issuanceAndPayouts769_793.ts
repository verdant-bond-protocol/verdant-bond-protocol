import { createHash } from "node:crypto";

export interface MethodologySnapshot {
  methodologyId: string;
  version: string;
  parameters: Record<string, string | number>;
}

export interface BoundIssuanceRecord {
  bondId: string;
  methodologyId: string;
  methodologyVersion: string;
  snapshotHash: string;
  boundAtIso: string;
}

export function bindMethodologySnapshotAtIssuance(
  bondId: string,
  snapshot: MethodologySnapshot,
  boundAtIso = new Date().toISOString(),
): BoundIssuanceRecord {
  const canonical = JSON.stringify({
    methodologyId: snapshot.methodologyId,
    version: snapshot.version,
    parameters: Object.keys(snapshot.parameters)
      .sort()
      .reduce<Record<string, string | number>>((acc, k) => {
        acc[k] = snapshot.parameters[k];
        return acc;
      }, {}),
  });
  return {
    bondId,
    methodologyId: snapshot.methodologyId,
    methodologyVersion: snapshot.version,
    snapshotHash: createHash("sha256").update(canonical).digest("hex"),
    boundAtIso,
  };
}

export interface PayoutLedgerEntry {
  payoutId: string;
  recipient: string;
  amountStroops: bigint;
}

export interface ChainPayoutEvent {
  payoutId: string;
  recipient: string;
  amountStroops: bigint;
  txHash: string;
}

export function reconcilePayoutLedgerAgainstChain(
  ledger: PayoutLedgerEntry[],
  chainEvents: ChainPayoutEvent[],
) {
  const chainById = new Map(chainEvents.map((e) => [e.payoutId, e]));
  const missingOnChain: PayoutLedgerEntry[] = [];
  const mismatched: Array<{ payoutId: string; ledgerAmount: bigint; chainAmount: bigint }> = [];
  const matched: ChainPayoutEvent[] = [];

  for (const entry of ledger) {
    const ev = chainById.get(entry.payoutId);
    if (!ev) {
      missingOnChain.push(entry);
    } else if (ev.amountStroops !== entry.amountStroops || ev.recipient !== entry.recipient) {
      mismatched.push({
        payoutId: entry.payoutId,
        ledgerAmount: entry.amountStroops,
        chainAmount: ev.amountStroops,
      });
    } else {
      matched.push(ev);
    }
  }

  return {
    reconciled: missingOnChain.length === 0 && mismatched.length === 0,
    matchedCount: matched.length,
    missingOnChain,
    mismatched,
  };
}

export async function runPayoutWithFailureInjection(
  payoutId: string,
  attemptFn: (attempt: number) => Promise<string>,
  maxRetries = 2,
): Promise<{ status: "settled" | "failed"; attempts: number; txHash?: string }> {
  let attempts = 0;
  while (attempts <= maxRetries) {
    attempts += 1;
    try {
      const txHash = await attemptFn(attempts);
      return { status: "settled", attempts, txHash };
    } catch {
      if (attempts > maxRetries) break;
    }
  }
  return { status: "failed", attempts };
}

export interface InvestorNotificationPrefs {
  investorId: string;
  emailEnabled: boolean;
  webhookEnabled: boolean;
  mutedEventTypes: string[];
}

export function filterDispatchableNotificationChannels(
  prefs: InvestorNotificationPrefs,
  eventType: string,
): Array<"email" | "webhook"> {
  if (prefs.mutedEventTypes.includes(eventType)) {
    return [];
  }
  const channels: Array<"email" | "webhook"> = [];
  if (prefs.emailEnabled) channels.push("email");
  if (prefs.webhookEnabled) channels.push("webhook");
  return channels;
}

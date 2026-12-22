import { createHash } from "node:crypto";

export interface ApiContractError {
  httpStatus: number;
  code: string;
  message: string;
  retryable: boolean;
}

const CONTRACT_ERROR_MAP: Record<string, ApiContractError> = {
  ERR_UNAUTHORIZED: {
    httpStatus: 403,
    code: "CONTRACT_UNAUTHORIZED",
    message: "Caller is not authorized to perform this bond operation.",
    retryable: false,
  },
  ERR_SUBSCRIPTION_FINALIZED: {
    httpStatus: 409,
    code: "SUBSCRIPTION_ALREADY_FINALIZED",
    message: "Subscription cannot be cancelled after settlement.",
    retryable: false,
  },
  ERR_PRICE_IMPACT_EXCEEDED: {
    httpStatus: 422,
    code: "PRICE_IMPACT_LIMIT_EXCEEDED",
    message: "Order exceeds configured price-impact threshold for this bond market.",
    retryable: false,
  },
  ERR_TRANSIENT_RPC: {
    httpStatus: 503,
    code: "CONTRACT_RPC_UNAVAILABLE",
    message: "Temporary Soroban RPC error; safe to retry with backoff.",
    retryable: true,
  },
};

export function mapContractErrorToApi(contractErrorCode: string): ApiContractError {
  return (
    CONTRACT_ERROR_MAP[contractErrorCode] ?? {
      httpStatus: 500,
      code: "CONTRACT_INTERNAL_ERROR",
      message: `Unhandled contract error: ${contractErrorCode}`,
      retryable: false,
    }
  );
}

export interface AuditBundleInput {
  bondId: string;
  issuer: string;
  couponEvents: Array<{ id: string; amountStroops: string; ledger: number }>;
  methodologyHash: string;
}

export function buildReproducibleBondAuditBundle(input: AuditBundleInput) {
  const normalizedEvents = [...input.couponEvents].sort((a, b) =>
    a.ledger !== b.ledger ? a.ledger - b.ledger : a.id.localeCompare(b.id),
  );
  const canonicalPayload = JSON.stringify({
    bondId: input.bondId,
    issuer: input.issuer,
    methodologyHash: input.methodologyHash,
    couponEvents: normalizedEvents,
  });
  const digest = createHash("sha256").update(canonicalPayload).digest("hex");
  return {
    bundleVersion: "1.0.0",
    digest,
    canonicalPayload,
  };
}

export interface PendingSubscription {
  subscriptionId: string;
  subscriber: string;
  amountStroops: bigint;
  status: "pending" | "settled" | "cancelled";
}

export function cancelPendingSubscription(
  subscription: PendingSubscription,
  caller: string,
): { subscription: PendingSubscription; refundStroops: bigint } {
  if (subscription.subscriber !== caller) {
    throw new Error("ERR_UNAUTHORIZED");
  }
  if (subscription.status === "cancelled") {
    return { subscription, refundStroops: 0n };
  }
  if (subscription.status !== "pending") {
    throw new Error("ERR_SUBSCRIPTION_FINALIZED");
  }
  return {
    subscription: { ...subscription, status: "cancelled" },
    refundStroops: subscription.amountStroops,
  };
}

export function validateBondMarketPriceImpact(
  orderSizeStroops: bigint,
  poolLiquidityStroops: bigint,
  maxImpactBps = 250n,
): { allowed: boolean; impactBps: bigint } {
  if (orderSizeStroops <= 0n || poolLiquidityStroops <= 0n) {
    return { allowed: false, impactBps: 10_000n };
  }
  const impactBps = (orderSizeStroops * 10_000n) / poolLiquidityStroops;
  return {
    allowed: impactBps <= maxImpactBps,
    impactBps,
  };
}

export interface ResourceBudget {
  maxItemsPerBatch: number;
  maxDurationMs: number;
  maxHeapDeltaBytes: number;
  maxRetries: number;
}

export const DEFAULT_RESOURCE_BUDGET: ResourceBudget = {
  maxItemsPerBatch: 5_000,
  maxDurationMs: 2_000,
  maxHeapDeltaBytes: 64 * 1024 * 1024,
  maxRetries: 3,
};

export interface LoadMeasurement {
  itemCount: number;
  durationMs: number;
  heapDeltaBytes: number;
  withinBudget: boolean;
  violations: string[];
}

export function authorizeBudgetOverride(
  role: string,
  requested: Partial<ResourceBudget>,
): ResourceBudget {
  if (role !== 'admin') {
    throw new Error('Forbidden: only admin may override resource budgets');
  }
  const merged: ResourceBudget = { ...DEFAULT_RESOURCE_BUDGET, ...requested };
  if (merged.maxItemsPerBatch <= 0 || merged.maxDurationMs <= 0 || merged.maxRetries < 0) {
    throw new Error('Invalid resource budget bounds');
  }
  return merged;
}

export async function runWithinBudget<T>(
  items: readonly T[],
  budget: ResourceBudget,
  processItem: (item: T, index: number) => void | Promise<void>,
): Promise<LoadMeasurement> {
  if (items.length > budget.maxItemsPerBatch) {
    throw new Error(
      `Batch size ${items.length} exceeds maxItemsPerBatch (${budget.maxItemsPerBatch})`,
    );
  }
  const startHeap = process.memoryUsage().heapUsed;
  const startMs = Date.now();
  for (let i = 0; i < items.length; i += 1) {
    await processItem(items[i], i);
  }
  const durationMs = Date.now() - startMs;
  const heapDeltaBytes = Math.max(0, process.memoryUsage().heapUsed - startHeap);

  const violations: string[] = [];
  if (durationMs > budget.maxDurationMs) {
    violations.push(`duration ${durationMs}ms > ${budget.maxDurationMs}ms`);
  }
  if (heapDeltaBytes > budget.maxHeapDeltaBytes) {
    violations.push(`heap delta ${heapDeltaBytes}B > ${budget.maxHeapDeltaBytes}B`);
  }
  return {
    itemCount: items.length,
    durationMs,
    heapDeltaBytes,
    withinBudget: violations.length === 0,
    violations,
  };
}

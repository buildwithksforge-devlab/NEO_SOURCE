import { setImmediate } from "node:timers/promises";

const burstSize = 10_001;
const dispatchBatch = 128;

export const workflowBurstEnabled = process.env["NEO_LOCAL_WORKFLOW_BURST"] === "1";
export const workflowBurstTimeoutMs = 300_000;

/** Offers a burst at once and drains the backlog without starving the test worker. */
export async function runWorkflowBurst(name: string, operate: (index: number) => Promise<void>) {
  const start = performance.now();
  const completed: number[] = [];
  const failures: unknown[] = [];
  for (let offset = 0; offset < burstSize; offset += dispatchBatch) {
    const count = Math.min(dispatchBatch, burstSize - offset);
    const outcomes = await Promise.allSettled(Array.from({ length: count }, async (_, index) => {
      await operate(offset + index);
      return performance.now() - start;
    }));
    for (const outcome of outcomes) {
      if (outcome.status === "fulfilled") completed.push(outcome.value);
      else failures.push(outcome.reason);
    }
    await setImmediate();
  }
  const elapsedMs = performance.now() - start;
  completed.sort((a, b) => a - b);
  const percentile = (p: number) => Math.round(completed[Math.ceil(completed.length * p) - 1] ?? 0);

  console.log(JSON.stringify({
    workflowBurst: name,
    environment: "single local PostgreSQL fixture connection",
    attempted: burstSize,
    maxDispatchedAtOnce: dispatchBatch,
    completed: completed.length,
    failed: failures.length,
    elapsedMs: Math.round(elapsedMs),
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95),
    p99Ms: percentile(0.99),
  }));

  if (failures.length) throw failures[0];
  return burstSize;
}

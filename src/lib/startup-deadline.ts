export const STARTUP_DEADLINE_MS = 8_000;
export const STAFF_READ_DEADLINE_MS = 14_000;

export async function withStartupDeadline<T>(
  read: PromiseLike<T>,
  timeoutMs = STARTUP_DEADLINE_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("NEØ could not connect in time. Try again.")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Cancel replaced reads and bound network waits without retrying any writes. */
export function startupReadSignal(signal?: AbortSignal, timeoutMs = STARTUP_DEADLINE_MS): AbortSignal {
  if (signal?.aborted) return signal;
  if (typeof AbortSignal.timeout === "function") {
    if (!signal) return AbortSignal.timeout(timeoutMs);
    if (typeof AbortSignal.any === "function") {
      return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    }
  }
  // Older mobile browsers support AbortController without the static helpers.
  const controller = new AbortController();
  const cancel = () => controller.abort(signal?.reason);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  controller.signal.addEventListener("abort", () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }, { once: true });
  signal?.addEventListener("abort", cancel, { once: true });
  return controller.signal;
}

/** Retry once when a startup read encounters a temporary connection or database error. */
export async function retryStartupRead<T extends { error: { code?: string | null; message?: string | null } | null }>(
  read: (signal: AbortSignal) => PromiseLike<T>,
): Promise<T> {
  const staffSignal = () => startupReadSignal(undefined, STAFF_READ_DEADLINE_MS);
  const result = await read(staffSignal());
  const error = result.error;
  if (!error) return result;
  const retryable = ["57014", "PGRST000", "PGRST001", "PGRST002", "PGRST003"].includes(error.code ?? "")
    || (!error.code && /abort|timeout|timed? out|failed to fetch|load failed|network/i.test(error.message ?? ""));
  if (!retryable) return result;
  // Spread reconnects when several staff members open a shift together.
  await new Promise((resolve) => setTimeout(resolve, 500 + Math.random() * 2_000));
  return read(staffSignal());
}

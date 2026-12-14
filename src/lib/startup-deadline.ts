export const STARTUP_DEADLINE_MS = 8_000;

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
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Retry once when a startup read encounters a temporary connection or database error. */
export async function retryStartupRead<T extends { error: { code?: string | null; message?: string | null } | null }>(
  read: (signal: AbortSignal) => PromiseLike<T>,
): Promise<T> {
  const result = await read(startupReadSignal());
  const error = result.error;
  if (!error) return result;
  const retryable = ["57014", "PGRST000", "PGRST001", "PGRST002", "PGRST003"].includes(error.code ?? "")
    || (!error.code && /abort|timeout|timed? out|failed to fetch|load failed|network/i.test(error.message ?? ""));
  if (!retryable) return result;
  // Spread reconnects when several staff members open a shift together.
  await new Promise((resolve) => setTimeout(resolve, 250 + Math.random() * 500));
  return read(startupReadSignal());
}

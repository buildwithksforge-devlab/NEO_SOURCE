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
export function startupReadSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(STARTUP_DEADLINE_MS);
  return signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeout]) : timeout;
}

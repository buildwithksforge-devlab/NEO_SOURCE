const SIMULATION_REQUEST_TIMEOUT_MS = 12_000;

/** Bound a test request while preserving any cancellation supplied by the caller. */
export const simulationBackendFetch: typeof fetch = (input, init) => {
  const caller = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const timeout = AbortSignal.timeout(SIMULATION_REQUEST_TIMEOUT_MS);
  const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
  return fetch(input, { ...init, signal });
};

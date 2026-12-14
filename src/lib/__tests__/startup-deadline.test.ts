import { afterEach, expect, it, vi } from "vitest";
import { retryStartupRead, startupReadSignal, withStartupDeadline } from "@/lib/startup-deadline";

afterEach(() => { vi.useRealTimers(); });

it("returns a fast session response without holding the introduction", async () => {
  vi.useFakeTimers();
  await expect(withStartupDeadline(Promise.resolve("session"))).resolves.toBe("session");
  expect(vi.getTimerCount()).toBe(0);
});

it("turns a stalled session restore into a recoverable error", async () => {
  vi.useFakeTimers();
  const waiting = withStartupDeadline(new Promise(() => {}), 50);
  const result = expect(waiting).rejects.toThrow("could not connect in time");
  await vi.advanceTimersByTimeAsync(50);
  await result;
  expect(vi.getTimerCount()).toBe(0);
});

it("cancels a directory read when the selected filter changes", () => {
  const previous = new AbortController();
  const signal = startupReadSignal(previous.signal);
  previous.abort();
  expect(signal.aborted).toBe(true);
});

it("retries a transient staff read with a fresh request deadline", async () => {
  const read = vi.fn()
    .mockResolvedValueOnce({ data: null, error: { code: "57014", message: "statement timeout" } })
    .mockResolvedValueOnce({ data: "staff access", error: null });
  await expect(retryStartupRead(read)).resolves.toEqual({ data: "staff access", error: null });
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.calls[0]?.[0]).not.toBe(read.mock.calls[1]?.[0]);
});

it("preserves a refused staff read without retrying authorization", async () => {
  const result = { data: null, error: { code: "42501", message: "permission denied" } };
  const read = vi.fn().mockResolvedValue(result);
  await expect(retryStartupRead(read)).resolves.toBe(result);
  expect(read).toHaveBeenCalledOnce();
});

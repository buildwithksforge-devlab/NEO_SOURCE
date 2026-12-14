import { afterEach, expect, it, vi } from "vitest";
import { startupReadSignal, withStartupDeadline } from "@/lib/startup-deadline";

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

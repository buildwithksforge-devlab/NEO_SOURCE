// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { LAUNCH_SPLASH_MARKUP, LAUNCH_SPLASH_SCRIPT, LAUNCH_SPLASH_STYLES } from "@/lib/launch-splash";
import { productIdentity } from "@/lib/product-identity";

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
  document.documentElement.classList.remove("neo-launched");
});

function openLaunchFrame() {
  vi.useFakeTimers();
  document.body.innerHTML = LAUNCH_SPLASH_MARKUP;
  const reload = vi.fn();
  const shell = {
    setTimeout: window.setTimeout.bind(window),
    sessionStorage,
    localStorage,
    location: { reload },
    neoLaunchDone: () => {},
  };
  new Function("window", "document", LAUNCH_SPLASH_SCRIPT)(shell, document);
  return { reload, ready: () => shell.neoLaunchDone() };
}

it("keeps a visible reload control when the app fails to paint", () => {
  const { reload } = openLaunchFrame();
  vi.advanceTimersByTime(9000);
  expect(document.getElementById("neo-launch")?.hasAttribute("aria-hidden")).toBe(false);
  expect(document.getElementById("neo-launch-recovery")?.hidden).toBe(false);
  document.getElementById("neo-launch-retry")?.click();
  expect(reload).toHaveBeenCalledOnce();
});

it("removes the recovery frame once the destination paints", () => {
  const { ready } = openLaunchFrame();
  vi.advanceTimersByTime(5500);
  ready();
  vi.advanceTimersByTime(400);
  expect(document.getElementById("neo-launch")).toBeNull();
  expect(document.documentElement.classList.contains("neo-launched")).toBe(true);
});

it("uses the Enzua logo and staged U-to-circle launch when built for Enzua", () => {
  if (productIdentity.brand !== "enzua") return;

  expect(LAUNCH_SPLASH_MARKUP).toContain('src="/enzua-wordmark.svg"');
  expect(LAUNCH_SPLASH_MARKUP).toContain('data-product-brand="enzua"');
  expect(LAUNCH_SPLASH_MARKUP).toContain('src="/imarvo-wordmark.svg"');
  expect(LAUNCH_SPLASH_MARKUP).toContain('class="neo-launch__spinner"');
  expect(LAUNCH_SPLASH_STYLES).toContain("@keyframes enzua-mark-arrive");
  expect(LAUNCH_SPLASH_STYLES).toContain("@keyframes enzua-loader-close");
  expect(LAUNCH_SPLASH_STYLES).toContain("@keyframes enzua-wordmark-in");
  expect(LAUNCH_SPLASH_STYLES).toContain("prefers-reduced-motion: reduce");
  expect(LAUNCH_SPLASH_SCRIPT).toContain("var floor = 2450");
  expect(LAUNCH_SPLASH_SCRIPT).toContain("if (wordmark && !keepProductBrand) wordmark.hidden = true");
});

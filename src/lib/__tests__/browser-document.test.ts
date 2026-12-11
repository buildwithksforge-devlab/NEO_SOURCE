// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDocumentPrintWindow } from "../browser-document";

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function fixture() {
  vi.stubGlobal("URL", { createObjectURL: vi.fn(() => "blob:receipt"), revokeObjectURL: vi.fn() });
  const handle = openDocumentPrintWindow();
  handle.show(new Blob(["%PDF-1.7"], { type: "application/pdf" }), "receipt-pos-123.pdf");
  const frame = document.querySelector("iframe")!;
  return { handle, frame };
}

describe("canonical PDF browser printing", () => {
  it("hands the actual PDF to the browser print dialog on load without another click", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const { frame } = fixture();
    const viewer = frame.contentWindow!;
    const print = vi.spyOn(viewer, "print").mockImplementation(() => {});
    vi.spyOn(viewer, "focus").mockImplementation(() => {});
    expect(frame.src).toBe("blob:receipt");
    expect(frame.title).toBe("receipt-pos-123.pdf");
    expect(print).not.toHaveBeenCalled();
    frame.dispatchEvent(new Event("load"));
    expect(print).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    viewer.dispatchEvent(new Event("afterprint"));
    expect(frame.isConnected).toBe(false);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:receipt");
  });

  it.each(["viewer rejection", "load timeout"])("offers the same PDF when printing hits a %s", (reason) => {
    vi.useFakeTimers();
    const { frame, handle } = fixture();
    if (reason === "viewer rejection") {
      const viewer = frame.contentWindow!;
      vi.spyOn(viewer, "focus").mockImplementation(() => {});
      vi.spyOn(viewer, "print").mockImplementation(() => { throw new Error("Viewer blocked"); });
      frame.dispatchEvent(new Event("load"));
    } else {
      vi.advanceTimersByTime(15_000);
    }
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("The print dialog could not open");
    const [open, download] = [...alert!.querySelectorAll("a")];
    expect(open?.href).toBe("blob:receipt");
    expect(download?.download).toBe("receipt-pos-123.pdf");
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    handle.close();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  });
});

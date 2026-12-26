/** Print the authorized PDF through the browser, keeping the current work page open. */
export function openDocumentPrintWindow() {
  let closed = false;
  let cleanup = () => {};

  return {
    close: () => {
      closed = true;
      cleanup();
    },
    show: (blob: Blob, filename: string) => {
      if (closed) return;

      const url = URL.createObjectURL(blob);
      const frame = document.createElement("iframe");
      frame.title = filename;
      frame.tabIndex = -1;
      frame.setAttribute("aria-hidden", "true");
      frame.style.cssText = "position:fixed;width:1px;height:1px;right:0;bottom:0;border:0;opacity:0;pointer-events:none";

      let target: Window | null = null;
      let timer: number;
      let handoff: HTMLDivElement | null = null;
      let finished = false;
      const restoreFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      cleanup = () => {
        if (finished) return;
        finished = true;
        window.clearTimeout(timer);
        window.removeEventListener("afterprint", cleanup);
        try {
          target?.removeEventListener("afterprint", cleanup);
        } catch {
          // The native PDF viewer may be isolated by the browser.
        }
        frame.remove();
        handoff?.remove();
        URL.revokeObjectURL(url);
        if (!closed) restoreFocus?.focus();
      };

      const fallback = () => {
        if (finished || handoff) return;
        window.clearTimeout(timer);
        frame.remove();
        handoff = document.createElement("div");
        handoff.setAttribute("role", "alert");
        handoff.className = "fixed right-4 bottom-4 z-[2147483647] w-[min(90vw,28rem)] rounded-lg border border-border bg-card p-4 text-card-foreground shadow-lg";
        const notice = document.createElement("p");
        notice.textContent = "The print dialog could not open. Open the PDF to print it.";
        const open = document.createElement("a");
        open.href = url;
        open.target = "_blank";
        open.rel = "noopener";
        open.textContent = "Open PDF";
        open.className = "rounded-md bg-primary px-3 py-2 text-primary-foreground";
        const download = document.createElement("a");
        download.href = url;
        download.download = filename;
        download.textContent = "Download PDF";
        download.className = "rounded-md border border-border px-3 py-2";
        const dismiss = document.createElement("button");
        dismiss.type = "button";
        dismiss.textContent = "Dismiss";
        dismiss.className = "rounded-md px-3 py-2 text-muted-foreground hover:bg-muted";
        dismiss.onclick = cleanup;
        const actions = document.createElement("div");
        actions.className = "mt-3 flex flex-wrap gap-2 text-sm";
        actions.append(open, download, dismiss);
        handoff.append(notice, actions);
        document.body.append(handoff);
      };

      frame.addEventListener("load", () => {
        if (finished || handoff) return;
        window.clearTimeout(timer);
        try {
          target = frame.contentWindow;
          if (!target || typeof target.print !== "function") {
            fallback();
            return;
          }
          window.addEventListener("afterprint", cleanup, { once: true });
          target.addEventListener("afterprint", cleanup, { once: true });
          timer = window.setTimeout(cleanup, 5 * 60_000);
          target.focus();
          target.print();
        } catch {
          window.removeEventListener("afterprint", cleanup);
          fallback();
        }
      }, { once: true });
      frame.addEventListener("error", fallback, { once: true });
      timer = window.setTimeout(fallback, 15_000);
      frame.src = url;
      document.body.append(frame);
    },
  };
}

export function downloadDocumentPdf(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

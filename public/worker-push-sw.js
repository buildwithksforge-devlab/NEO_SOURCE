// This worker handles notifications only. It never caches documents, APIs or records.
// Taking control does not reload open pages or discard unsaved work.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
/* Product worker alerts. No private guest, financial, or staff information is sent to a lock screen. */
self.addEventListener("push", (event) => {
  const requestedBrand = new URL(self.location.href).searchParams.get("brand");
  const brandName = requestedBrand === "enzua" ? "enzua" : "NEØ";
  const icon = brandName.toLowerCase() === "enzua"
    ? "/brand/enzua/v0.9/icons/enzua-app-icon-light-192.png"
    : "/pwa-192x192.png";
  let notificationId = "";
  try {
    notificationId = String(event.data?.json()?.notificationId || "");
  } catch {
    // A malformed payload still opens the inbox rather than crashing the worker.
  }
  event.waitUntil(
    self.registration.showNotification(`${brandName} · New work alert`, {
      body: "Open your work inbox to review the latest update.",
      icon,
      badge: "/favicon-32x32.png",
      tag: notificationId ? `${brandName.toLowerCase()}-${notificationId}` : `${brandName.toLowerCase()}-work-alert`,
      data: { url: "/notifications" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const url = new URL(event.notification.data?.url || "/notifications", self.location.origin);
    if (url.origin !== self.location.origin) return;
    const clientsInScope = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const existing = clientsInScope.find((client) => new URL(client.url).origin === url.origin);
    if (existing) {
      await existing.navigate(url.href);
      return existing.focus();
    }
    return self.clients.openWindow(url.href);
  })());
});

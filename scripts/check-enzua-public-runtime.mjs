const origin = new URL(process.argv[2] ?? "https://enzua.enzuaio.workers.dev");
if (origin.protocol !== "https:" || origin.hostname !== "enzua.enzuaio.workers.dev") {
  throw new Error("Enzua runtime check refuses an unexpected public origin");
}

async function get(path) {
  const response = await fetch(new URL(path, origin), {
    headers: { accept: "text/html,application/manifest+json,application/json" },
    signal: AbortSignal.timeout(15_000),
    redirect: "manual",
  });
  if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
  return response;
}

const home = await get("/");
const html = await home.text();
const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s+/g, " ").trim() ?? "";
if (!/Enzua/i.test(title) || /NEØ|NEO Kilele/i.test(title)) {
  throw new Error("Public page title does not identify Enzua exclusively");
}
if (!html.includes("/brand/enzua/v0.9/icons/favicon.svg") || !html.includes("/enzua.webmanifest")) {
  throw new Error("Public page did not publish the Enzua favicon and install manifest");
}

const auth = await get("/auth");
const authHtml = await auth.text();
const authTitle = authHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s+/g, " ").trim() ?? "";
if (!/Enzua/i.test(authTitle) || /NEØ|NEO Kilele/i.test(authTitle)) {
  throw new Error("Sign-in page title does not identify Enzua exclusively");
}

const manifestMatch = html.match(/<link\b(?=[^>]*\brel=["']manifest["'])(?=[^>]*\bhref=["']([^"']+)["'])[^>]*>/i);
const manifestPath = manifestMatch?.[1];
if (!manifestPath) throw new Error("Enzua web manifest link is missing");
const manifestResponse = await get(manifestPath);
const manifest = await manifestResponse.json();
if (!/^enzua\b/i.test(String(manifest.name ?? "")) || String(manifest.short_name ?? "").toLowerCase() !== "enzua") {
  throw new Error("Published install manifest is not Enzua-branded");
}
if (!Array.isArray(manifest.icons) || !manifest.icons.some((icon) => String(icon.src ?? "").startsWith("/brand/enzua/v0.9/icons/enzua-"))) {
  throw new Error("Published install manifest does not reference an Enzua icon");
}

console.log(JSON.stringify({ origin: origin.origin, home: home.status, auth: auth.status, manifest: "Enzua", branding: "passed" }));

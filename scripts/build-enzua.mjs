import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Keep Enzua as an explicit build target. Secrets are never read or copied by
// this script; Cloudflare supplies browser-safe VITE_* values at build time.
process.env.VITE_PRODUCT_BRAND = "enzua";

const viteCli = fileURLToPath(new URL("../node_modules/vite/bin/vite.js", import.meta.url));
const result = spawnSync(process.execPath, [viteCli, "build", "--configLoader", "runner"], {
  stdio: "inherit",
  env: process.env,
});

if (result.error) throw result.error;
process.exitCode = result.status ?? 1;

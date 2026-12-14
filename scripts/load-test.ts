/**
 * Read-only API load smoke for an explicitly isolated Supabase project.
 *
 * This does not simulate the 34 operational workflows or prove production
 * capacity. It runs bounded reads under a dedicated test user's RLS scope.
 * It deliberately has no session-file fallback and performs no writes.
 *
 * Usage: set NEO_LOADTEST_MODE=isolated and supply the dedicated target,
 * publishable key and test-user access token. Then run:
 *   bun scripts/load-test.ts [concurrency] [iterations]
 */

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set ${name} for an explicitly isolated load-test target.`);
  return value;
}

if (process.env["NEO_LOADTEST_MODE"] !== "isolated") {
  throw new Error("Refusing load: set NEO_LOADTEST_MODE=isolated and use a dedicated non-production project.");
}
const target = new URL(required("NEO_LOADTEST_URL"));
const allowedHost = required("NEO_LOADTEST_ALLOWED_HOST").toLowerCase();
if (target.protocol !== "https:" || target.username || target.password || target.pathname !== "/" || target.search || target.hash || target.hostname.toLowerCase() !== allowedHost) {
  throw new Error("Refusing load: URL must be HTTPS and match the explicit NEO_LOADTEST_ALLOWED_HOST.");
}
if (target.hostname.endsWith(".workers.dev") || target.hostname.endsWith(".lovable.app")) {
  throw new Error("Refusing load against a published application host.");
}
const configuredApplicationUrls = [process.env["VITE_SUPABASE_URL"], process.env["SUPABASE_URL"]]
  .filter((value): value is string => Boolean(value?.trim()));
if (configuredApplicationUrls.length === 0) {
  throw new Error("Refusing load: set the normal application Supabase URL so the production-target guard can compare it.");
}
const applicationOrigins = new Set<string>();
for (const productionUrl of configuredApplicationUrls) {
  try {
    const parsed = new URL(productionUrl);
    if (parsed.hostname.toLowerCase().includes("your_project")) throw new Error("invalid placeholder");
    applicationOrigins.add(parsed.origin);
  } catch (error) {
    throw new Error("Refusing load: the normal application Supabase URL is malformed or still a placeholder.", { cause: error });
  }
}
if (applicationOrigins.has(target.origin)) throw new Error("Refusing load: target matches a configured application Supabase URL.");
for (const appUrl of [process.env["VITE_PUBLIC_SITE_URL"], process.env["PUBLIC_SITE_URL"], process.env["SITE_URL"]]) {
  if (!appUrl?.trim()) continue;
  try {
    if (new URL(appUrl).origin === target.origin) {
      throw new Error("Refusing load: target matches a configured published application URL.");
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Refusing load:")) throw error;
    throw new Error("Refusing load: a configured application URL is malformed.", { cause: error });
  }
}
const API_ORIGIN = target.origin;
const KEY = required("NEO_LOADTEST_PUBLISHABLE_KEY");
const token = required("NEO_LOADTEST_ACCESS_TOKEN");
const timeoutMs = Number(process.env["NEO_LOADTEST_TIMEOUT_MS"] ?? 15_000);
if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 60_000) {
  throw new Error("NEO_LOADTEST_TIMEOUT_MS must be an integer from 500 to 60000.");
}

const headers = {
  apikey: KEY,
  Authorization: `Bearer ${token}`,
  "Content-Type": "application/json",
  Prefer: "count=none",
};

type Action = { name: string; run: (signal: AbortSignal) => Promise<Response> };

const actions: Action[] = [
  {
    name: "menu items list",
    run: (signal) =>
      fetch(
        `${API_ORIGIN}/rest/v1/menu_items?select=id,name,availability,category_id,station_id&order=display_order.asc,name.asc&limit=200`,
        { headers, signal },
      ),
  },
  {
    name: "menu categories list",
    run: (signal) =>
      fetch(`${API_ORIGIN}/rest/v1/menu_categories?select=id,name,menu_id&order=display_order.asc&limit=200`, {
        headers,
        signal,
      }),
  },
  {
    name: "stock items with levels",
    run: (signal) =>
      fetch(
        `${API_ORIGIN}/rest/v1/stock_items?select=id,name,sku,base_unit,average_cost,active,stock_levels(quantity_on_hand,location_id)&order=name.asc&limit=200`,
        { headers, signal },
      ),
  },
  {
    name: "notifications inbox",
    run: (signal) =>
      fetch(
        `${API_ORIGIN}/rest/v1/notifications?select=id,title,category,priority,read_at,created_at&order=created_at.desc&limit=50`,
        { headers, signal },
      ),
  },
  {
    name: "suppliers list",
    run: (signal) =>
      fetch(
        `${API_ORIGIN}/rest/v1/suppliers?select=id,name,code,active,payment_terms&order=name.asc&limit=200`,
        { headers, signal },
      ),
  },
  {
    name: "purchase orders list",
    run: (signal) =>
      fetch(
        `${API_ORIGIN}/rest/v1/purchase_orders?select=id,order_number,status,total_amount,supplier_id,expected_date&order=created_at.desc&limit=100`,
        { headers, signal },
      ),
  },
  {
    name: "goods receipts list",
    run: (signal) =>
      fetch(
        `${API_ORIGIN}/rest/v1/goods_receipts?select=id,grn_number,status,total_value,accrual_journal_id,received_at&order=received_at.desc&limit=100`,
        { headers, signal },
      ),
  },
  {
    name: "stock levels by store",
    run: (signal) =>
      fetch(
        `${API_ORIGIN}/rest/v1/stock_levels?select=stock_item_id,location_id,quantity_on_hand,quantity_reserved,updated_at&order=updated_at.desc&limit=300`,
        { headers, signal },
      ),
  },
];

const concurrency = Number(process.argv[2] ?? 20);
const iterations = Number(process.argv[3] ?? 10);
if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 1000
  || !Number.isSafeInteger(iterations) || iterations < 1 || iterations > 1_000_000) {
  throw new Error("Use concurrency 1..1000 and iterations 1..1000000; distribute larger load across isolated workers.");
}

const samples = new Map<string, number[]>();
const failures = new Map<string, number>();

async function worker(seed: number) {
  for (let i = 0; i < iterations; i += 1) {
    const action = actions[(seed + i) % actions.length]!;
    const started = performance.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await action.run(controller.signal);
      await res.arrayBuffer();
      const ms = performance.now() - started;
      if (!res.ok) failures.set(action.name, (failures.get(action.name) ?? 0) + 1);
      else (samples.get(action.name) ?? samples.set(action.name, []).get(action.name)!).push(ms);
    } catch {
      failures.set(action.name, (failures.get(action.name) ?? 0) + 1);
    } finally {
      clearTimeout(timeout);
    }
  }
}

function pct(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[Math.max(0, idx)] ?? 0);
}

const started = performance.now();
await Promise.all(Array.from({ length: concurrency }, (_, i) => worker(i)));
const elapsed = (performance.now() - started) / 1000;

const total = [...samples.values()].reduce((t, v) => t + v.length, 0);
console.log(
  `\nNEØ isolated read-load test — ${concurrency} concurrent workers x ${iterations} actions ` +
    `(${total} completed in ${elapsed.toFixed(1)}s, ${(total / elapsed).toFixed(1)} req/s)\n`,
);
console.log("action                     n     p50     p95     p99     max   failed");
for (const action of actions) {
  const v = samples.get(action.name) ?? [];
  if (v.length === 0 && !failures.has(action.name)) continue;
  console.log(
    action.name.padEnd(24) +
      String(v.length).padStart(6) +
      `${pct(v, 50)}ms`.padStart(8) +
      `${pct(v, 95)}ms`.padStart(8) +
      `${pct(v, 99)}ms`.padStart(8) +
      `${pct(v, 100)}ms`.padStart(8) +
      String(failures.get(action.name) ?? 0).padStart(9),
  );
}

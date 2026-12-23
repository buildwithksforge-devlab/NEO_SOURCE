import http from 'k6/http';
import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import { resolveIsolatedScaleTarget } from './target-guard.js';

// Read-only hosted load profile for an explicitly isolated Supabase project.
// It intentionally has no mutation/payment/provider endpoints. Run multiple
// distributed k6 generators against the same isolated deployment, with each
// generator assigned its share of NEO_SCALE_TARGET_RPS.

const target = resolveIsolatedScaleTarget(__ENV);
const required = (name) => {
  const value = __ENV[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
};

const key = required('NEO_SCALE_PUBLISHABLE_KEY');
const token = required('NEO_SCALE_TEST_USER_ACCESS_TOKEN');
const targetRps = Number(required('NEO_SCALE_TARGET_RPS'));
const maxVus = Number(__ENV.NEO_SCALE_MAX_VUS ?? 20000);
const ramp = __ENV.NEO_SCALE_RAMP_DURATION ?? '5m';
const hold = __ENV.NEO_SCALE_HOLD_DURATION ?? '5m';
const p95Ms = Number(__ENV.NEO_SCALE_SLO_P95_MS ?? 500);
const p99Ms = Number(__ENV.NEO_SCALE_SLO_P99_MS ?? 1500);

if (!Number.isSafeInteger(targetRps) || targetRps < 1 || targetRps > 100000) {
  throw new Error('NEO_SCALE_TARGET_RPS must be an integer from 1 to 100000 per generator.');
}
if (!Number.isSafeInteger(maxVus) || maxVus < 1 || maxVus > 100000) {
  throw new Error('NEO_SCALE_MAX_VUS must be an integer from 1 to 100000 per generator.');
}
if (!Number.isFinite(p95Ms) || p95Ms < 1 || !Number.isFinite(p99Ms) || p99Ms < p95Ms) {
  throw new Error('SLO latency limits are invalid.');
}

const requestLatency = new Trend('neo_read_latency_ms', true);
const requestFailures = new Rate('neo_read_failures');
const completedReads = new Counter('neo_completed_reads');
const requestNames = ['menu_items', 'menu_categories', 'stock_items', 'notifications', 'suppliers', 'purchase_orders', 'goods_receipts', 'stock_levels'];
const rates = [0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 1].map((share) => Math.max(1, Math.floor(targetRps * share)));

export const options = {
  scenarios: {
    isolated_read_mix: {
      executor: 'ramping-arrival-rate',
      startRate: rates[0],
      timeUnit: '1s',
      preAllocatedVUs: Math.min(maxVus, Math.max(100, rates[0] * 2)),
      maxVUs,
      stages: rates.flatMap((rate) => [
        { target: rate, duration: ramp },
        { target: rate, duration: hold },
      ]),
      gracefulStop: '30s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.001'],
    dropped_iterations: ['count==0'],
    neo_read_failures: ['rate<0.001'],
    neo_read_latency_ms: [`p(95)<${p95Ms}`, `p(99)<${p99Ms}`],
  },
  noConnectionReuse: false,
  userAgent: 'NEO-Isolated-Capacity-Profile/1.0',
};

const requests = {
  menu_items: 'menu_items?select=id,name,availability,category_id,station_id&order=display_order.asc,name.asc&limit=200',
  menu_categories: 'menu_categories?select=id,name,menu_id&order=display_order.asc&limit=200',
  stock_items: 'stock_items?select=id,name,sku,base_unit,average_cost,active,stock_levels(quantity_on_hand,location_id)&order=name.asc&limit=200',
  notifications: 'notifications?select=id,title,category,priority,read_at,created_at&order=created_at.desc&limit=50',
  suppliers: 'suppliers?select=id,name,code,active,payment_terms&order=name.asc&limit=200',
  purchase_orders: 'purchase_orders?select=id,order_number,status,total_amount,supplier_id,expected_date&order=created_at.desc&limit=100',
  goods_receipts: 'goods_receipts?select=id,grn_number,status,total_value,accrual_journal_id,received_at&order=received_at.desc&limit=100',
  stock_levels: 'stock_levels?select=stock_item_id,location_id,quantity_on_hand,quantity_reserved,updated_at&order=updated_at.desc&limit=300',
};

export default function () {
  const name = requestNames[Math.floor(Math.random() * requestNames.length)];
  const response = http.get(`${target.origin}/rest/v1/${requests[name]}`, {
    headers: {
      apikey: key,
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      Prefer: 'count=none',
    },
    tags: { request: name },
    timeout: '15s',
  });
  const ok = check(response, { [`${name} returns 2xx`]: (result) => result.status >= 200 && result.status < 300 });
  requestLatency.add(response.timings.duration, { request: name });
  requestFailures.add(!ok, { request: name });
  if (ok) completedReads.add(1, { request: name });
}

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  "supabase/migrations/20261130140000_pms_nightly_accommodation_scheduler.sql",
  "utf8",
);

describe("PMS nightly accommodation scheduler source contract", () => {
  it("uses the canonical accommodation scheduler", () => {
    expect(migration).toContain(
      "public.neo_pms_post_accommodation_scheduled(true)",
    );
  });

  it("uses Nairobi local time rather than assuming cron timezone", () => {
    expect(migration).toContain(
      "now() AT TIME ZONE 'Africa/Nairobi'",
    );
    expect(migration).toContain(
      "extract(hour FROM local_now)::integer <> 2",
    );
  });

  it("installs a named idempotent pg_cron job only when pg_cron exists", () => {
    expect(migration).toContain("extname = 'pg_cron'");
    expect(migration).toContain(
      "jobname = 'neo-pms-nightly-accommodation'",
    );
    expect(migration).toContain("cron.unschedule");
    expect(migration).toContain("cron.schedule");
    expect(migration).toContain("'10 * * * *'");
  });

  it("does not grant scheduler execution to service_role", () => {
    expect(migration).toContain(
      "FROM PUBLIC, anon, authenticated, service_role",
    );
    expect(migration).not.toMatch(
      /GRANT\s+EXECUTE[\s\S]*neo_pms_accommodation_cron_tick[\s\S]*service_role/i,
    );
  });

  it("does not automatically activate a property", () => {
    expect(migration).not.toMatch(
      /INSERT\s+INTO\s+public\.neo_pms_accommodation_automation_settings/i,
    );
    expect(migration).not.toMatch(
      /UPDATE\s+public\.neo_pms_accommodation_automation_settings/i,
    );
  });

  it("does not install pg_cron itself", () => {
    expect(migration).not.toMatch(
      /CREATE\s+EXTENSION[\s\S]*pg_cron/i,
    );
  });
});

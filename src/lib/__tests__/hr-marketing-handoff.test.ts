import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("department handoff safeguards", () => {
  it("requires complete approved attendance, overtime and leave before payroll writes", () => {
    const data = readFileSync("src/lib/hr-data.ts", "utf8");
    const build = data.slice(data.indexOf("export function useBuildPayrollInputs"));
    const read = build.slice(0, build.indexOf("const active ="));
    expect(read.match(/\.eq\("status", "approved"\)/g)).toHaveLength(3);
    expect(read).toContain("[employees, attendance, overtime, leave]");
    expect(read.match(/readPayrollSource\(/g)).toHaveLength(4);
    expect(data).toContain("if (source.error) throw source.error");
    expect(data).toContain("source.count !== expected");
    expect(read).toContain('["draft", "hr_review"]');
    expect(build.indexOf("await Promise.all")).toBeLessThan(build.indexOf('.from("payroll_input_records")'));
  });

  it("checks saved campaign approval and current consent before queuing recipients", () => {
    const data = readFileSync("src/lib/marketing-data.ts", "utf8");
    const launch = data.slice(data.indexOf("export function useLaunchCampaign"));
    const beforeQueue = launch.slice(0, launch.indexOf('.from("communication_queue")'));
    expect(beforeQueue).toContain('can("marketing", "approve")');
    expect(beforeQueue).toContain('campaign?.status !== "approved" || campaign.approval_status !== "approved"');
    expect(beforeQueue).toContain("await checkCampaignEligibility");
    expect(beforeQueue).toContain("count !== audience.length");
    expect(beforeQueue).toContain("if (!reachable.length) return { campaignId, queued: 0 }");
    expect(data).toMatch(/function checkCampaignEligibility[\s\S]*?"mkt_can_send"[\s\S]*?fail\(error\)/);
    expect(launch).toContain('onConflict: "organization_id,idempotency_key", ignoreDuplicates: true');
  });

  it("reads the current campaign in the drawer and hides launch from other staff", () => {
    const route = readFileSync("src/routes/_shell.marketing.campaigns.tsx", "utf8");
    expect(route).toContain("const current = useCampaign(id)");
    expect(route).toMatch(/\{mayApprove \? <Button[\s\S]*?launch\.mutate\(id\)/);
    expect(route).toContain("launch.isPending || audienceError");
  });
});

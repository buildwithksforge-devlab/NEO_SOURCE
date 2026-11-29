import { beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({
  value: { access_token: "test-token" } as null | { access_token: string },
}));

vi.mock("@/integrations/supabase/client",()=>({
  supabase:{
    rpc:vi.fn(),
    auth:{
      getSession:async()=>({data:{session:session.value}}),
    },
  },
}));

import { supabase } from "@/integrations/supabase/client";
import { guardedRpc } from "@/lib/rpc-guard";
import { resetRpcTelemetry } from "@/lib/rpc-telemetry";

import {
  complimentaryExecutionPayload,
  executeApprovedComplimentary,
} from "@/lib/complimentary-pos-execution";

const order="00000000-0000-4000-8000-000000000001";
const item="00000000-0000-4000-8000-000000000002";
const approval="00000000-0000-4000-8000-000000000003";

const rpc = supabase.rpc as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  rpc.mockReset();
  session.value = { access_token: "test-token" };
  resetRpcTelemetry();
});

describe("complimentary execution identity",()=>{

  it("uses the exact canonical three-argument contract",()=>{

    expect(
      complimentaryExecutionPayload(order,item,approval)
    ).toEqual({
      _order:order,
      _item:item,
      _approval:approval,
    });
  });

  it("rejects invalid order identity",()=>{

    expect(()=>complimentaryExecutionPayload(
      "",item,approval
    )).toThrow();
  });

  it("rejects invalid item identity",()=>{

    expect(()=>complimentaryExecutionPayload(
      order,"invalid",approval
    )).toThrow();
  });

  it("rejects invalid approval identity",()=>{

    expect(()=>complimentaryExecutionPayload(
      order,item,""
    )).toThrow();
  });

  it("never supplies client pricing overrides",()=>{

    expect(
      Object.keys(
        complimentaryExecutionPayload(order,item,approval)
      ).sort()
    ).toEqual([
      "_order","_item","_approval"
    ].sort());
  });

  it("accepts matching execution evidence",async()=>{

    rpc.mockResolvedValueOnce({
      data:{
        ok:true,
        order_id:order,
        order_item_id:item,
        approval_id:approval,
      },
      error:null,
    } as any);

    await expect(
      executeApprovedComplimentary(order,item,approval)
    ).resolves.toMatchObject({
      ok:true,
    });
  });

  it("rejects mismatched execution evidence",async()=>{

    rpc.mockResolvedValueOnce({
      data:{
        ok:true,
        order_id:order,
        order_item_id:approval,
        approval_id:approval,
      },
      error:null,
    } as any);

    await expect(
      executeApprovedComplimentary(order,item,approval)
    ).rejects.toThrow();
  });
});

describe("guarded execution and pagination", () => {
  it("rejects signed-out complimentary execution before dispatch", async () => {
    session.value = null;

    await expect(
      executeApprovedComplimentary(order, item, approval)
    ).rejects.toThrow(/session|sign in/i);

    expect(rpc).not.toHaveBeenCalled();
  });

  it("preserves the exact range, count option and response count", async () => {
    const rows = [{ order_id: order }];
    const range = vi.fn(() => Promise.resolve({
      data: rows, error: null, count: 401,
    }));
    const client = { rpc: vi.fn(() => ({ range })) };

    const result = await guardedRpc(
      client as never,
      "neo_pos_finance_room_transfer_register",
      { _branch: approval },
      { count: "exact" },
      { from: 200, to: 399 },
    );

    expect(client.rpc).toHaveBeenCalledExactlyOnceWith(
      "neo_pos_finance_room_transfer_register",
      { _branch: approval },
      { count: "exact" },
    );
    expect(range).toHaveBeenCalledExactlyOnceWith(200, 399);
    expect(result).toEqual({ data: rows, error: null, count: 401 });
  });

  it("preserves a verified zero count", async () => {
    const client = {
      rpc: vi.fn(async () => ({ data: [], error: null, count: 0 })),
    };

    const result = await guardedRpc(
      client, "neo_pos_finance_room_transfer_register",
    );

    expect(result.count).toBe(0);
    expect(result.error).toBeNull();
  });

  it("returns null when the provider omits the count", async () => {
    const client = {
      rpc: vi.fn(async () => ({ data: [], error: null })),
    };

    const result = await guardedRpc(
      client, "neo_pos_finance_room_transfer_register",
    );

    expect(result.count).toBeNull();
  });

  it("does not create a paginated request without a session", async () => {
    session.value = null;
    const client = { rpc: vi.fn() };

    const result = await guardedRpc(
      client, "neo_pos_finance_room_transfer_register",
      {}, { count: "exact" }, { from: 0, to: 199 },
    );

    expect(client.rpc).not.toHaveBeenCalled();
    expect(result.error?.code).toBe("no_session");
    expect(result.count).toBeNull();
  });
});

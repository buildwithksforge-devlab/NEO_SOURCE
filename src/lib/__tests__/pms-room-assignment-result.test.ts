import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAssignRoom, useTransferRoom } from "@/lib/pms-data";

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), invalidate: vi.fn(), success: vi.fn() }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("@/lib/rpc-guard", () => ({ guardedRpc: mocks.rpc }));
vi.mock("@tanstack/react-query", () => ({ useMutation: (options: unknown) => options, useQueryClient: () => ({ invalidateQueries: mocks.invalidate }) }));
vi.mock("sonner", () => ({ toast: { success: mocks.success, error: vi.fn() } }));

type Mutation = { mutationFn: (input: unknown) => Promise<unknown>; onSuccess: () => void };

beforeEach(() => vi.clearAllMocks());

describe("Reception room assignment evidence", () => {
  it.each([
    ["pms_assign_room", useAssignRoom, { reservation: "stay", room: "room", reason: "Arrival" }],
    ["pms_transfer_room", useTransferRoom, { reservation: "stay", toRoom: "room", reason: "Guest request", moveType: "transfer" }],
  ] as const)("requires a saved assignment from %s", async (command, useCommand, input) => {
    const mutation = useCommand() as unknown as Mutation;
    mocks.rpc.mockResolvedValueOnce({ data: null, error: null })
      .mockResolvedValueOnce({ data: "00000000-0000-4000-8000-000000000001", error: null });
    await expect(mutation.mutationFn(input)).rejects.toThrow("was not confirmed");
    expect(mocks.success).not.toHaveBeenCalled();
    await expect(mutation.mutationFn(input)).resolves.toBe("00000000-0000-4000-8000-000000000001");
    expect(mocks.rpc).toHaveBeenLastCalledWith({}, command, expect.objectContaining({ _reservation: "stay" }));
    mutation.onSuccess();
    expect(mocks.success).toHaveBeenCalledOnce();
  });
});

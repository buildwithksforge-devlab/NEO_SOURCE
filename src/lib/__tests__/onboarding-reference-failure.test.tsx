// @vitest-environment jsdom
import React from "react";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { afterEach, it, expect, vi } from "vitest";
import { ImportWizard } from "@/components/onboarding/ImportWizard";
import { domainByKey } from "@/lib/onboarding/domains";
const { state, retry } = vi.hoisted(() => ({
  state: { failed: true, loading: false },
  retry: vi.fn(),
}));
vi.mock("@/lib/onboarding/data", () => {
  const query = () => ({
    data: [],
    isLoading: false,
    error: null,
    refetch: retry,
  });
  const mutation = () => ({
    isPending: false,
    mutate: vi.fn(),
    mutateAsync: vi.fn(),
  });
  return {
    useOnboardingMasters: () => ({
      data: {},
      isLoading: false,
      error: null,
      refetch: retry,
    }),
    useExistingIdentities: () => ({
      data: new Map(),
      isLoading: state.loading,
      error: state.failed ? new Error("Denied") : null,
      refetch: retry,
    }),
    useStageBatch: mutation,
    useRunImport: mutation,
    useCreateMaster: mutation,
    useOnboardingBatch: query,
    useOnboardingDrafts: query,
    useMappingTemplates: query,
    useSaveMappingTemplate: mutation,
    useSaveDraft: mutation,
    useDiscardBatch: mutation,
    useOnboardingBatchRows: query,
  };
});
vi.mock("@/lib/branches", () => ({
  useBranchScope: () => ({ activeBranch: { name: "Property" } }),
}));
vi.mock("@/components/onboarding/CreateMasterDialog", () => ({
  CreateMasterDialog: () => null,
}));
vi.mock("@/components/onboarding/OnboardingWorkspace", () => ({
  OnboardingWorkspace: ({
    footer,
    children,
  }: {
    footer: React.ReactNode;
    children: React.ReactNode;
  }) => (
    <div>
      {footer}
      {children}
    </div>
  ),
}));
afterEach(() => {
  cleanup();
  retry.mockReset();
  state.failed = true;
  state.loading = false;
});
it("shows an identity failure and retries both reference reads", () => {
  render(
    <ImportWizard
      domain={domainByKey("stock_items")!}
      entryPoint="test"
      open
      onOpenChange={() => {}}
    />,
  );
  expect(screen.getByRole("alert").textContent).toContain("Import is locked");
  fireEvent.click(
    screen.getByRole("button", { name: "Retry existing records" }),
  );
  expect(retry).toHaveBeenCalledTimes(2);
});
it("shows that reference reads must finish before importing", () => {
  state.failed = false;
  state.loading = true;
  render(
    <ImportWizard
      domain={domainByKey("stock_items")!}
      entryPoint="test"
      open
      onOpenChange={() => {}}
    />,
  );
  expect(screen.getByRole("status").textContent).toContain(
    "Loading existing records",
  );
});

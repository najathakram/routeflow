import * as React from "react";
import fs from "node:fs";
import path from "node:path";
import { renderHook, waitFor as waitForHook } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";
import { useMergeCustomers } from "@/lib/api/customers";

/**
 * W-2376 (F2 of W-2358): a refused customer merge shows exactly ONE toast. The app-wide handler owns it (fixed copy by
 * code, then status); the customers page adds none of its own. Runs the REAL hook and the REAL `handleMutationError`.
 */
const mockGlobalToast = jest.fn();
const post = jest.fn();

jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { post: (...a: unknown[]) => post(...a) },
}));

const PLAIN = "A contact was just logged for this customer. Refresh the page and merge again.";

async function failMerge(error: Error) {
  post.mockRejectedValue(error);
  const queryClient = queryClientWithGlobalErrorToast(mockGlobalToast);
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useMergeCustomers(), { wrapper });
  result.current.mutate({ primaryId: "a", secondaryId: "b" });
  await waitForHook(() => expect(result.current.isError).toBe(true));
}

describe("W-2376 customer merge: one toast per refusal", () => {
  beforeEach(() => jest.clearAllMocks());

  it("the contact-race 409 shows the plain sentence once", async () => {
    await failMerge(
      refusal(409, { code: "CUSTOMER_MERGE_CONTACT_RACE", message: "RAW SERVER TEXT" }),
    );
    expect(mockGlobalToast).toHaveBeenCalledTimes(1);
    expect(mockGlobalToast).toHaveBeenCalledWith({ title: PLAIN, variant: "error" });
  });

  it("any other merge error shows one toast", async () => {
    await failMerge(refusal(500, { message: "boom" }));
    expect(mockGlobalToast).toHaveBeenCalledTimes(1);
  });

  it("the customers page adds no second toast of its own to a failed merge", () => {
    const page = fs.readFileSync(
      path.resolve(__dirname, "..", "app/(dashboard)/customers/page.tsx"),
      "utf8",
    );
    expect(page).not.toContain("Failed to merge customers");
  });
});

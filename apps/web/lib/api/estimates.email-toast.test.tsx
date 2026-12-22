import * as React from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { API_ERROR_CODES } from "@routeflow/types";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { useEmailEstimate } from "@/lib/api/estimates";

/**
 * W-2474 (seat B, R-4041): a refused estimate email showed TWO toasts, the app-wide MutationCache handler and the
 * dialog's own. This runs the REAL hook and the REAL `handleMutationError`, and drives the error path the way
 * SendEstimateDialog does (`ownedErrorToast` in the mutate-level onError).
 */
const mockGlobalToast = jest.fn(); // the app-wide MutationCache handler
const dialogToast = jest.fn(); // the dialog's own toast
const post = jest.fn();

jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { post: (...a: unknown[]) => post(...a) },
}));

describe("W-2474 estimate email refusal: one toast", () => {
  it("a 409 ESTIMATE_SEND_IN_PROGRESS shows exactly one toast across the app-wide and dialog toasts", async () => {
    post.mockRejectedValue(
      refusal(409, { code: API_ERROR_CODES.ESTIMATE_SEND_IN_PROGRESS, message: "busy" }),
    );
    const queryClient = queryClientWithGlobalErrorToast(mockGlobalToast);
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useEmailEstimate(), { wrapper });
    result.current.mutate(
      { id: "est-1", expectedUpdatedAt: "2026-12-01T10:00:00.000Z" },
      {
        onError: (e) =>
          ownedErrorToast(dialogToast, e, () => ({
            title: "Couldn't email the estimate",
            variant: "error",
          })),
      },
    );
    await waitFor(() => expect(result.current.isError).toBe(true));
    await waitFor(() => expect(dialogToast).toHaveBeenCalled());
    expect(mockGlobalToast.mock.calls.length + dialogToast.mock.calls.length).toBe(1);
  });
});

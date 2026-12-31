import * as React from "react";
import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { act, createTestQueryClient, renderHook, waitFor } from "@/test-utils/render";
import { useSaveInvoiceAddress } from "./invoices";

const mockPatch = jest.fn();
jest.mock("../api-client", () => ({
  apiClient: { patch: (...a: unknown[]) => mockPatch(...a) },
}));
afterEach(() => onlineManager.setOnline(true));

it("W-3703: offline the address save fails at once, and nothing is saved later by itself", async () => {
  onlineManager.setOnline(false);
  mockPatch.mockRejectedValue(new Error("Network Error"));
  const client = createTestQueryClient();
  const { result } = renderHook(() => useSaveInvoiceAddress(), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  act(() => result.current.mutate({ id: "inv-1", shipTo: null }));
  await waitFor(() => expect(result.current.isError).toBe(true));
  onlineManager.setOnline(true);
  await new Promise((done) => setTimeout(done, 50));
  expect(mockPatch).toHaveBeenCalledTimes(1);
});

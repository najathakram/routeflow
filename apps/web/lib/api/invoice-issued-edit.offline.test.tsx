import * as React from "react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { apiClient } from "@/lib/api-client";
import { useInvoiceEditPreview } from "./invoice-issued-edit";

jest.mock("@/lib/api-client", () => ({ apiClient: { post: jest.fn() } }));

/** W-2583: a paused request would leave a sent sale's fields held with nothing said. */
it("a Review pressed offline fails instead of waiting for the connection", async () => {
  (apiClient.post as jest.Mock).mockRejectedValue(new Error("Network Error"));
  onlineManager.setOnline(false);
  try {
    const client = new QueryClient();
    const { result } = renderHook(() => useInvoiceEditPreview(), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    result.current.mutate({ id: "inv-1", items: [] });
    await waitFor(() => expect(result.current.isError).toBe(true));
  } finally {
    onlineManager.setOnline(true);
  }
});

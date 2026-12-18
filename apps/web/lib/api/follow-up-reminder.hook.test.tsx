import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useSendInvoiceReminder } from "./invoices";

const mockPost = jest.fn();
jest.mock("../api-client", () => ({
  apiClient: { get: jest.fn(), post: (...a: unknown[]) => mockPost(...a) },
}));

/** W-1493 PR-2: a sent reminder writes a contact on the server, so the open Follow up list must re-read. */
describe("useSendInvoiceReminder", () => {
  it("success invalidates the follow-up worklist", async () => {
    mockPost.mockResolvedValue({ data: { success: true, sentTo: "a@acme.test" } });
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const refresh = jest.spyOn(client, "invalidateQueries");
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useSendInvoiceReminder(), { wrapper });
    act(() => result.current.mutate({ id: "inv-1" }));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(refresh).toHaveBeenCalledWith({ queryKey: ["collections", "follow-up"] });
  });
});

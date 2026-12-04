import * as React from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { undoReturnUrl, useUndoReturn } from "./inline-returns";

/**
 * B1660 PR-1: "Undo this return" calls the EXISTING inline cancel (no new money path). The URL is built in one place
 * (PR-2 points a STANDARD return at its own route there), and a success refreshes everything the cancel touched.
 */
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { post: (...a: unknown[]) => mockPost(...a), get: jest.fn() },
}));

beforeEach(() => mockPost.mockReset());

describe("useUndoReturn (B1660)", () => {
  it("useUndoReturn posts the inline cancel URL and invalidates credit-notes, invoices, returns, customers, orders, products, inventory", async () => {
    mockPost.mockResolvedValueOnce({
      data: { id: "r1", status: "CANCELLED", orderId: "o1", customerId: "c1" },
    });
    const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const spy = jest.spyOn(qc, "invalidateQueries");
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useUndoReturn(), { wrapper });

    await act(async () => {
      await result.current.mutateAsync({ id: "r1", kind: "INLINE" });
    });

    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost).toHaveBeenCalledWith("/returns/inline/r1/cancel", {});
    const keys = spy.mock.calls.map((c) =>
      JSON.stringify((c[0] as { queryKey: unknown }).queryKey),
    );
    expect(keys).toEqual(
      expect.arrayContaining([
        '["returns"]',
        '["returns","r1"]',
        '["credit-notes"]',
        '["invoices"]',
        '["customers"]',
        '["orders"]',
        '["products"]',
        '["inventory"]',
      ]),
    );
  });

  it("the URL is built in one function from the return's id and kind", () => {
    expect(undoReturnUrl({ id: "r 1", kind: "INLINE" })).toBe("/returns/inline/r%201/cancel");
  });
});

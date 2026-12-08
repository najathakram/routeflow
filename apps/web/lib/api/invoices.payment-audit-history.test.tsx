/**
 * W-1504 PR1: every write the payment page offers (edit, void, bounce) refreshes that payment's History.
 */
import * as React from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { useSetCheckStatus, useUpdateInvoicePayment, useVoidPayment } from "./invoices";

jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

const client = createTestQueryClient();
const spy = jest.spyOn(client, "invalidateQueries");
function Wrapper({ children }: { children: React.ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
const HISTORY = ["audit-history", "payment", "pay-1"];

beforeEach(() => {
  spy.mockClear();
  (apiClient.patch as jest.Mock).mockResolvedValue({ data: { id: "inv-1", success: true } });
});

const keys = () => spy.mock.calls.map((c) => (c[0] as { queryKey: unknown[] }).queryKey);

describe("payment hooks invalidate the payment's History", () => {
  it("void", async () => {
    const { result } = renderHook(() => useVoidPayment(), { wrapper: Wrapper });
    await act(
      async () =>
        void (await result.current.mutateAsync({ invoiceId: "inv-1", paymentId: "pay-1" })),
    );
    expect(keys()).toContainEqual(HISTORY);
  });
  it("bounce (check status)", async () => {
    const { result } = renderHook(() => useSetCheckStatus(), { wrapper: Wrapper });
    await act(
      async () =>
        void (await result.current.mutateAsync({
          invoiceId: "inv-1",
          paymentId: "pay-1",
          status: "BOUNCED",
        } as Parameters<typeof result.current.mutateAsync>[0])),
    );
    expect(keys()).toContainEqual(HISTORY);
  });
  it("edit", async () => {
    const { result } = renderHook(() => useUpdateInvoicePayment(), { wrapper: Wrapper });
    await act(
      async () =>
        void (await result.current.mutateAsync({
          invoiceId: "inv-1",
          paymentId: "pay-1",
        } as Parameters<typeof result.current.mutateAsync>[0])),
    );
    expect(keys()).toContainEqual(HISTORY);
  });
});

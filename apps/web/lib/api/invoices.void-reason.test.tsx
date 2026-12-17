/**
 * W-1503 K2w: the two staff void mutations pass the chosen reason in the body, and send no body at all without one.
 */
import * as React from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { useDeleteInvoicePayment, usePaymentVoidImpact, useVoidPayment } from "./invoices";

jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

const client = createTestQueryClient();
function Wrapper({ children }: { children: React.ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
const ids = { invoiceId: "inv-1", paymentId: "pay-1" };

beforeEach(() => {
  jest.clearAllMocks();
  (apiClient.patch as jest.Mock).mockResolvedValue({ data: { success: true } });
  (apiClient.delete as jest.Mock).mockResolvedValue({ data: { id: "inv-1" } });
});

describe("staff void passes the reason (W-1503 K2w)", () => {
  it("DELETE carries { reason } when one is chosen and nothing when not", async () => {
    const { result } = renderHook(() => useDeleteInvoicePayment(), { wrapper: Wrapper });
    await act(
      async () => void (await result.current.mutateAsync({ ...ids, reason: "MISAPPLIED" })),
    );
    expect(apiClient.delete).toHaveBeenLastCalledWith("/invoices/inv-1/payments/pay-1", {
      data: { reason: "MISAPPLIED" },
    });
    await act(async () => void (await result.current.mutateAsync(ids)));
    expect(apiClient.delete).toHaveBeenLastCalledWith("/invoices/inv-1/payments/pay-1");
  });

  it("PATCH void carries the reason with the write-off ack, and nothing when neither is set", async () => {
    const { result } = renderHook(() => useVoidPayment(), { wrapper: Wrapper });
    await act(
      async () =>
        void (await result.current.mutateAsync({
          ...ids,
          reason: "STAFF_VOID",
          ackWriteOffGrow: true,
        })),
    );
    expect(apiClient.patch).toHaveBeenLastCalledWith("/invoices/inv-1/payments/pay-1/void", {
      ackWriteOffGrow: true,
      reason: "STAFF_VOID",
    });
    await act(async () => void (await result.current.mutateAsync(ids)));
    expect(apiClient.patch).toHaveBeenLastCalledWith("/invoices/inv-1/payments/pay-1/void");
  });

  it("a 409 VOID_REASON_REQUIRED on the void makes the dialog read its impact again", async () => {
    const spy = jest.spyOn(client, "invalidateQueries");
    (apiClient.delete as jest.Mock).mockRejectedValueOnce({
      response: { status: 409, data: { code: "VOID_REASON_REQUIRED" } },
    });
    const { result } = renderHook(() => useDeleteInvoicePayment(), { wrapper: Wrapper });
    await act(async () => void (await result.current.mutateAsync(ids).catch(() => null)));
    expect(spy).toHaveBeenCalledWith({
      queryKey: ["invoices", "inv-1", "payments", "pay-1", "void-impact"],
    });
  });

  it("reads the void impact only when asked", async () => {
    (apiClient.get as jest.Mock).mockResolvedValue({ data: { reasonRequired: true } });
    const off = renderHook(() => usePaymentVoidImpact("inv-1", undefined), { wrapper: Wrapper });
    expect(off.result.current.fetchStatus).toBe("idle");
    const on = renderHook(() => usePaymentVoidImpact("inv-1", "pay-1"), { wrapper: Wrapper });
    await act(async () => void (await on.result.current.refetch()));
    expect(apiClient.get).toHaveBeenCalledWith("/invoices/inv-1/payments/pay-1/void-impact");
  });
});

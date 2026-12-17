/**
 * W-1504 PR1: every write the bill page offers refreshes the bill's History (`auditHistoryKey`, lib/api/audit.ts).
 */
import * as React from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import {
  useMoveVendorBillPaymentToCredit,
  useRecordVendorBillPayment,
  useRevertVendorBillToDraft,
  useVoidVendorBill,
} from "./vendor-bills";

jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

const client = createTestQueryClient();
const spy = jest.spyOn(client, "invalidateQueries");
function Wrapper({ children }: { children: React.ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
const HISTORY = ["audit-history", "VendorBill", "bill-1"];

beforeEach(() => {
  spy.mockClear();
  (apiClient.post as jest.Mock).mockResolvedValue({ data: {} });
});

const keys = () => spy.mock.calls.map((c) => (c[0] as { queryKey: unknown[] }).queryKey);

describe("bill hooks invalidate the bill's History", () => {
  it("void", async () => {
    const { result } = renderHook(() => useVoidVendorBill(), { wrapper: Wrapper });
    await act(async () => void (await result.current.mutateAsync({ id: "bill-1" })));
    expect(keys()).toContainEqual(HISTORY);
  });
  it("revert to draft", async () => {
    const { result } = renderHook(() => useRevertVendorBillToDraft(), { wrapper: Wrapper });
    await act(async () => void (await result.current.mutateAsync("bill-1")));
    expect(keys()).toContainEqual(HISTORY);
  });
  it("record payment", async () => {
    const { result } = renderHook(() => useRecordVendorBillPayment(), { wrapper: Wrapper });
    await act(
      async () =>
        void (await result.current.mutateAsync({ id: "bill-1", amount: 5, method: "CASH" })),
    );
    expect(keys()).toContainEqual(HISTORY);
  });
  it("move payment to credit", async () => {
    const { result } = renderHook(() => useMoveVendorBillPaymentToCredit(), { wrapper: Wrapper });
    await act(
      async () => void (await result.current.mutateAsync({ billId: "bill-1", paymentId: "p-1" })),
    );
    expect(keys()).toContainEqual(HISTORY);
  });
});

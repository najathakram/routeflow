import * as React from "react";
import { MutationCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { handleMutationError } from "../mutation-error-toast";
import { useRecordInvoicePayment, useRecordPaymentStandalone } from "./invoices";
import { auditHistoryKey } from "./audit";

let reject: (e: unknown) => void = () => undefined;
let resolve: (v: unknown) => void = () => undefined;
jest.mock("../api-client", () => ({
  apiClient: {
    post: jest.fn(
      () =>
        new Promise((yes, no) => {
          resolve = yes;
          reject = no;
        }),
    ),
  },
}));

function setup() {
  const toast = jest.fn();
  const qc: QueryClient = new QueryClient({
    mutationCache: new MutationCache({
      onError: (error, _v, _c, mutation) =>
        handleMutationError(error, mutation.options, toast, { push: jest.fn() }),
    }),
  });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return { qc, toast, wrapper };
}

describe("record payment: a 400 is said once, page open or not", () => {
  it.each([
    ["open", false, 0],
    ["left", true, 1],
  ])("page %s", async (_name, leave, globalToasts) => {
    const { toast, wrapper } = setup();
    const pageToast = jest.fn();
    const { result, unmount } = renderHook(() => useRecordInvoicePayment(), { wrapper });
    await act(async () => {
      result.current.mutate({ id: "i1", method: "CASH", amount: 1 } as never, {
        onError: pageToast,
      });
    });
    if (leave) unmount();
    await act(async () => reject({ response: { status: 400, data: { message: "Too much" } } }));
    expect(toast).toHaveBeenCalledTimes(globalToasts);
    expect(pageToast).toHaveBeenCalledTimes(leave ? 0 : 1);
  });
});

describe("a customer payment refreshes the invoice's History and the customer's figures", () => {
  it("names both", async () => {
    const { qc, wrapper } = setup();
    const spy = jest.spyOn(qc, "invalidateQueries");
    const { result } = renderHook(() => useRecordPaymentStandalone(), { wrapper });
    await act(async () => {
      result.current.mutate({
        customerId: "c1",
        allocations: [{ invoiceId: "i1", amount: 1 }],
      } as never);
    });
    await act(async () => resolve({ data: { payments: [] } }));
    const keys = spy.mock.calls.map((c) => c[0]?.queryKey);
    expect(keys).toContainEqual(auditHistoryKey("invoice", "i1"));
    expect(keys).toContainEqual(["customers", "c1"]);
  });
});

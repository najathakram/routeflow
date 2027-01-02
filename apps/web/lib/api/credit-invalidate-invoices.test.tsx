import * as React from "react";
import { renderHook, act, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@routeflow/ui/web";

// B1660 triage (c): a credit given from the form can change what an invoice page shows, so a save must also drop
// the invoice caches (the invoice page was stale after a products save until a reload).
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({ apiClient: { post: (...a: unknown[]) => mockPost(...a) } }));
import { useCreateCreditMemo } from "./credit-memos";
import { useCreateCreditNote } from "./credit-notes";

function keysAfter(hook: () => { mutate: (v: never) => void }, response: object) {
  mockPost.mockResolvedValue({ data: response });
  const qc = new QueryClient();
  const spy = jest.spyOn(qc, "invalidateQueries");
  const { result } = renderHook(hook, {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>
        <ToastProvider>{children}</ToastProvider>
      </QueryClientProvider>
    ),
  });
  return { result, spy };
}
const keyList = (spy: jest.SpyInstance) =>
  spy.mock.calls.map((c) => JSON.stringify((c[0] as { queryKey: unknown }).queryKey));

it("a products save (POST /credit-memos) invalidates the invoice queries", async () => {
  const { result, spy } = keysAfter(() => useCreateCreditMemo() as never, {
    orderId: "o1",
    customerId: "c1",
  });
  await act(async () => {
    result.current.mutate({} as never);
  });
  await waitFor(() => expect(spy).toHaveBeenCalled());
  expect(keyList(spy)).toContain('["invoices"]');
});

it("an amount save (POST /credit-notes) invalidates the invoice queries, and that invoice's own", async () => {
  const { result, spy } = keysAfter(() => useCreateCreditNote() as never, {
    customerId: "c1",
    invoiceId: "inv-1",
  });
  await act(async () => {
    result.current.mutate({} as never);
  });
  await waitFor(() => expect(spy).toHaveBeenCalled());
  expect(keyList(spy)).toContain('["invoices"]');
  expect(keyList(spy)).toContain('["invoices","inv-1"]');
});

import * as React from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useUpdateOrderItems } from "./orders";

// B1659 MF1 (R-1672): a save that carried `invoiceUpdate` changed the invoice too, so the invoice
// caches refresh with the order's. A plain edit leaves them alone.
const patch = jest.fn();
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { patch: (...a: unknown[]) => patch(...a) },
}));

function setup() {
  const qc = new QueryClient();
  const spy = jest.spyOn(qc, "invalidateQueries");
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useUpdateOrderItems(), { wrapper });
  const keys = () => spy.mock.calls.map((c) => (c[0] as { queryKey: unknown[] }).queryKey[0]);
  return { result, keys };
}

describe("useUpdateOrderItems — invoice caches (B1659 MF1)", () => {
  beforeEach(() => patch.mockReset().mockResolvedValue({ data: { id: "o1" } }));

  it("a save with invoiceUpdate invalidates the invoices too", async () => {
    const { result, keys } = setup();
    result.current.mutate({ id: "o1", items: [], invoiceUpdate: { dryRun: false } } as any);
    await waitFor(() => expect(keys()).toContain("orders"));
    expect(keys()).toContain("invoices");
  });

  it("a plain save leaves the invoices alone", async () => {
    const { result, keys } = setup();
    result.current.mutate({ id: "o1", items: [] } as any);
    await waitFor(() => expect(keys()).toContain("orders"));
    expect(keys()).not.toContain("invoices");
  });
});

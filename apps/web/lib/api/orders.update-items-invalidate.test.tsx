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

// #1531 (B93): the edit response is the order + lines, not the detail read's full shape; it must not
// replace what the detail page already cached (the fields it lacks stay until the refetch lands).
describe("useUpdateOrderItems — order cache (B93)", () => {
  it("merges the response over the cached order, keeping fields the response lacks", async () => {
    patch.mockReset().mockResolvedValue({ data: { id: "o1", total: 20, revisionNumber: 3 } });
    const qc = new QueryClient();
    qc.setQueryData(["orders", "o1"], { id: "o1", total: 10, deliveryInstructions: "back door" });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useUpdateOrderItems(), { wrapper });
    result.current.mutate({ id: "o1", items: [] } as any);
    await waitFor(() => expect((qc.getQueryData(["orders", "o1"]) as any).total).toBe(20));
    expect(qc.getQueryData(["orders", "o1"])).toMatchObject({
      revisionNumber: 3,
      deliveryInstructions: "back door",
    });
  });
});

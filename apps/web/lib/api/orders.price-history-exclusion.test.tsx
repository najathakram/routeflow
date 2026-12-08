import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { useCustomerPriceHistory } from "./orders";

const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (...args: unknown[]) => mockGet(...args) },
}));

const wrap = (qc: QueryClient) => {
  const W = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return W;
};

describe("useCustomerPriceHistory (W-1870)", () => {
  beforeEach(() => {
    mockGet.mockReset();
    mockGet.mockResolvedValue({ data: {} });
  });

  it("sends only the customer id when no invoice is being edited", async () => {
    const qc = new QueryClient();
    const { result } = renderHook(() => useCustomerPriceHistory("c1"), { wrapper: wrap(qc) });
    await waitFor(() => expect(result.current.data).toBeDefined());
    expect(mockGet).toHaveBeenCalledWith("/orders/price-history", { params: { customerId: "c1" } });
  });

  it("sends the invoice being edited and keeps its answer apart from the plain one", async () => {
    const qc = new QueryClient();
    const edited = renderHook(() => useCustomerPriceHistory("c1", "inv-1"), { wrapper: wrap(qc) });
    await waitFor(() => expect(edited.result.current.data).toBeDefined());
    expect(mockGet).toHaveBeenCalledWith("/orders/price-history", {
      params: { customerId: "c1", excludeInvoiceId: "inv-1" },
    });
    const plain = renderHook(() => useCustomerPriceHistory("c1"), { wrapper: wrap(qc) });
    await waitFor(() => expect(plain.result.current.data).toBeDefined());
    expect(mockGet).toHaveBeenCalledTimes(2);
  });
});

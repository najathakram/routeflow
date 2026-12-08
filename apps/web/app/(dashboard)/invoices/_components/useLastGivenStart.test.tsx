import * as React from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { customerLinePrice } from "@routeflow/pricing";
import { createTestQueryClient } from "@/test-utils/render";
import { useLastGivenStart } from "./useLastGivenStart";

/** W-1870 PR-3 glue: the start is decided from an answer already in hand, for staff who may edit prices, on a STANDARD pack line. */

const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (...args: unknown[]) => mockGet(...args) },
}));
let mockAllowed = true;
jest.mock("@/lib/api/my-permissions", () => ({ usePriceEditAllowed: () => mockAllowed }));

const product = {
  unit: "Box",
  unitsPerBox: 12,
  pricePerUnit: "10.00",
  priceTier2: "9.00",
  priceTier3: "8.00",
  priceTier4: null,
  priceTier5: null,
};
const std = customerLinePrice({ product, tier: 1 });
const special = customerLinePrice({ product, tier: 3 });
const input = (over: Record<string, unknown> = {}) => ({
  productId: "p1",
  linePrice: std,
  listPrice: 10,
  productUnitsPerBox: 12 as number | null,
  unitLine: false,
  ...over,
});

function setup(memory: unknown, customerId: string | null = "c1", excludeInvoiceId?: string) {
  mockGet.mockResolvedValue({ data: memory });
  const client = createTestQueryClient();
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useLastGivenStart({ customerId, excludeInvoiceId }), { wrapper });
}
const ROW = {
  lastPrice: 7,
  stickyPrice: null,
  listPriceAtTime: 10,
  lastDay: "2026-09-26",
  lastUnitsPerBox: 12,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockAllowed = true;
});

describe("useLastGivenStart", () => {
  it("starts a STANDARD pack line at the last price with its day, once the memory has settled", async () => {
    const { result } = setup({ p1: ROW });
    expect(result.current.startFor(input())).toBeNull(); // pending: no start
    await waitFor(() => expect(result.current.settled).toBe(true));
    expect(result.current.startFor(input())).toEqual({
      unitPrice: 7,
      priceType: "DISCOUNTED",
      basis: "last-discount",
      lastDay: "2026-09-26",
    });
  });

  it("never starts while the memory read failed or is pending", async () => {
    mockGet.mockRejectedValue(new Error("boom"));
    const client = createTestQueryClient();
    const { result } = renderHook(() => useLastGivenStart({ customerId: "c1" }), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.settled).toBe(false);
    expect(result.current.startFor(input())).toBeNull();
  });

  it("never starts without the price-edit right", async () => {
    mockAllowed = false;
    const { result } = setup({ p1: ROW });
    await waitFor(() => expect(result.current.settled).toBe(true));
    expect(result.current.startFor(input())).toBeNull();
  });

  it("never starts over a SPECIAL price, on a pack mismatch, on a unit line, or from an older server's row", async () => {
    const { result } = setup({
      p1: ROW,
      old: { lastPrice: 7, stickyPrice: null, listPriceAtTime: 10 },
    });
    await waitFor(() => expect(result.current.settled).toBe(true));
    expect(result.current.startFor(input({ linePrice: special }))).toBeNull();
    expect(result.current.startFor(input({ productUnitsPerBox: 24 }))).toBeNull();
    expect(result.current.startFor(input({ unitLine: true }))).toBeNull();
    expect(result.current.startFor(input({ productId: "old" }))).toBeNull();
    expect(result.current.startFor(input({ productId: "none" }))).toBeNull();
  });

  it("carries the invoice being edited to the memory read, and no customer means no read", async () => {
    setup({ p1: ROW }, "c1", "inv-1");
    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    expect(mockGet.mock.calls[0][1]).toEqual({
      params: { customerId: "c1", excludeInvoiceId: "inv-1" },
    });
    jest.clearAllMocks();
    const { result } = setup({ p1: ROW }, null);
    expect(mockGet).not.toHaveBeenCalled();
    expect(result.current.startFor(input())).toBeNull();
  });
});

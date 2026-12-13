/**
 * @jest-environment jsdom
 */
/**
 * W-1478 (T9, T11): the stock line under each Create purchase order line, fed by ONE debounced
 * stock-position read. The HTTP layer (apiClient) is mocked; the real hook runs.
 */
import * as React from "react";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CreatePOModal } from "./PurchaseOrdersCreateModal";

const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => {
  const actual = jest.requireActual("@routeflow/ui/web");
  return { ...actual, useToast: () => ({ toast: mockToast }) };
});

const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    post: jest.fn(),
    patch: jest.fn(),
  },
}));
const mockCreate = jest.fn();
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useCreatePurchaseOrder: () => ({ mutate: mockCreate, isPending: false }),
}));
jest.mock("@/lib/api/products", () => ({
  useProducts: () => ({ data: { data: [] }, isFetching: false }),
}));

const suppliers = [{ id: "s1", name: "Acme Supply", isActive: true }];
const products = [
  { id: "pa", name: "Alpha", sku: "A-1", unitsPerBox: 12 },
  { id: "pb", name: "Bravo", sku: "B-1", unitsPerBox: null },
  { id: "pc", name: "Charlie", sku: "C-1", unitsPerBox: null },
];
const row = (productId: string, over: object = {}) => ({
  productId,
  availablePieces: 24,
  reservedPieces: 6,
  onHandPieces: 30,
  incomingPieces: 0,
  incomingPoCount: 0,
  draftPieces: 0,
  ...over,
});

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <CreatePOModal
        suppliers={suppliers}
        products={products}
        onClose={() => {}}
        defaultSupplierId="s1"
      />
    </QueryClientProvider>,
  );
}
const pick = (line: number, id: string) =>
  fireEvent.change(screen.getByLabelText(`Product, line ${line}`), { target: { value: id } });

beforeEach(() => {
  jest.useFakeTimers();
  mockGet.mockReset();
  mockCreate.mockReset();
});
afterEach(() => jest.useRealTimers());

async function settle() {
  await act(async () => {
    jest.advanceTimersByTime(450);
  });
  await act(async () => {
    await Promise.resolve();
  });
}

describe("Create PO stock line (W-1478)", () => {
  it("T9: picking a product shows its stock line after the read", async () => {
    mockGet.mockResolvedValue({ data: { items: [row("pa")] } });
    mount();
    pick(1, "pa");
    await settle();
    await waitFor(() =>
      expect(screen.getByTestId("po-line-on-hand").textContent).toBe(
        "On hand 30 pcs (2 boxes + 6 pcs)",
      ),
    );
    expect(mockGet).toHaveBeenCalledWith("/inventory/stock-position", {
      params: { productIds: "pa", excludePoId: undefined },
    });
  });

  it("T9: shows 'Checking stock…' while the read is in flight", async () => {
    mockGet.mockReturnValue(new Promise(() => {}));
    mount();
    pick(1, "pa");
    expect(screen.getByText("Checking stock…")).toBeInTheDocument();
  });

  it("T9: available -4 reads red", async () => {
    mockGet.mockResolvedValue({
      data: { items: [row("pb", { availablePieces: -4, onHandPieces: 2 })] },
    });
    mount();
    pick(1, "pb");
    await settle();
    const avail = await screen.findByText(/^Available/);
    expect(avail.className).toContain("text-red-600");
  });

  it("T9: a failed read shows 'Stock unavailable' + Try again, and Create still submits", async () => {
    mockGet.mockRejectedValue(new Error("boom"));
    mount();
    pick(1, "pb");
    await settle();
    expect(await screen.findByText(/Stock unavailable/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Quantity, line 1"), { target: { value: "3" } });
    fireEvent.change(screen.getByLabelText(/^Cost per/), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Create PO" }));
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("T9: Try again re-reads", async () => {
    mockGet.mockRejectedValueOnce(new Error("boom"));
    mockGet.mockResolvedValue({ data: { items: [row("pb")] } });
    mount();
    pick(1, "pb");
    await settle();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await settle();
    await waitFor(() => expect(screen.getByTestId("po-line-on-hand")).toBeInTheDocument());
  });

  it("T11: three products picked fast make ONE request with all three ids", async () => {
    mockGet.mockResolvedValue({ data: { items: [row("pa"), row("pb"), row("pc")] } });
    mount();
    fireEvent.click(screen.getByRole("button", { name: /Add Row/ }));
    fireEvent.click(screen.getByRole("button", { name: /Add Row/ }));
    pick(1, "pc");
    pick(2, "pa");
    pick(3, "pb");
    expect(mockGet).not.toHaveBeenCalled();
    await settle();
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(mockGet.mock.calls[0][1]).toEqual({
      params: { productIds: "pa,pb,pc", excludePoId: undefined },
    });
  });
});

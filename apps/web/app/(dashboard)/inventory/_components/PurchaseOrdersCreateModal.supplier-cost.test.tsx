/**
 * @jest-environment jsdom
 */
/**
 * W-2080: Create purchase order. A supplier is required (the API refuses a missing one with 400), so an empty
 * Supplier marks the field and sends nothing; and a line's Cost pre-fills from the product's stored average.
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
  apiClient: { get: (...a: unknown[]) => mockGet(...a), post: jest.fn(), patch: jest.fn() },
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
  reservedPieces: 0,
  onHandPieces: 24,
  incomingPieces: 0,
  incomingPoCount: 0,
  draftPieces: 0,
  ...over,
});

function mount(supplierId?: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <CreatePOModal
        suppliers={suppliers}
        products={products}
        onClose={() => {}}
        defaultSupplierId={supplierId}
      />
    </QueryClientProvider>,
  );
}
const pick = (line: number, id: string) =>
  fireEvent.change(screen.getByLabelText(`Product, line ${line}`), { target: { value: id } });
const cost = (line = 0) => document.querySelector<HTMLInputElement>(`[name="cost-${line}"]`)!;

beforeEach(() => {
  jest.useFakeTimers();
  mockGet.mockReset();
  mockCreate.mockReset();
  mockToast.mockReset();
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

describe("Create PO supplier is required (W-2080)", () => {
  it("an empty supplier marks the field and sends no request", async () => {
    mockGet.mockResolvedValue({ data: { items: [] } });
    mount();
    pick(1, "pb");
    fireEvent.change(screen.getByLabelText("Quantity, line 1"), { target: { value: "3" } });
    fireEvent.change(cost(), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Create PO" }));
    expect(mockCreate).not.toHaveBeenCalled();
    const select = screen.getByLabelText(/^Supplier/);
    expect(select).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent("Choose a supplier");
    expect(screen.queryByRole("option", { name: "No supplier" })).toBeNull();
  });

  it("picking a supplier clears the error and the PO is created as before", async () => {
    mockGet.mockResolvedValue({ data: { items: [] } });
    mount();
    pick(1, "pb");
    fireEvent.change(screen.getByLabelText("Quantity, line 1"), { target: { value: "3" } });
    fireEvent.change(cost(), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Create PO" }));
    fireEvent.change(screen.getByLabelText(/^Supplier/), { target: { value: "s1" } });
    expect(screen.queryByText("Choose a supplier")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Create PO" }));
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate.mock.calls[0][0]).toMatchObject({ supplierId: "s1" });
  });
});

describe("Create PO line cost pre-fills from the average (W-2080)", () => {
  it("a per-piece line takes the stored average once it is read", async () => {
    mockGet.mockResolvedValue({ data: { items: [row("pb", { averageCost: 2.2 })] } });
    mount("s1");
    pick(1, "pb");
    await settle();
    await waitFor(() => expect(cost().value).toBe("2.2"));
  });

  it("a boxed line takes the average per box, through the pricing helper", async () => {
    mockGet.mockResolvedValue({ data: { items: [row("pa", { averageCost: 2.2 })] } });
    mount("s1");
    pick(1, "pa");
    await settle();
    await waitFor(() => expect(cost().value).toBe("26.4"));
  });

  it("a boxed line fills 11, not 11.0004, when 11.00 is the only cents price (W-3052)", async () => {
    mockGet.mockResolvedValue({ data: { items: [row("pa", { averageCost: 0.9167 })] } });
    mount("s1");
    pick(1, "pa");
    await settle();
    await waitFor(() => expect(cost().value).toBe("11"));
  });

  it("stays empty when the average is unknown, null or 0", async () => {
    mockGet.mockResolvedValue({
      data: { items: [row("pb", { averageCost: null }), row("pc", { averageCost: 0 })] },
    });
    mount("s1");
    pick(1, "pb");
    fireEvent.click(screen.getByRole("button", { name: /Add Row/ }));
    pick(2, "pc");
    await settle();
    await screen.findAllByTestId("po-line-on-hand");
    expect(cost(0).value).toBe("");
    expect(cost(1).value).toBe("");
  });

  it("never overwrites a price the user typed, even one typed before the read lands", async () => {
    mockGet.mockResolvedValue({ data: { items: [row("pb", { averageCost: 2.2 })] } });
    mount("s1");
    pick(1, "pb");
    fireEvent.change(cost(), { target: { value: "3.5" } });
    await settle();
    await screen.findByTestId("po-line-on-hand");
    expect(cost().value).toBe("3.5");
  });

  it("a cost the user cleared after the pre-fill stays cleared", async () => {
    mockGet.mockResolvedValue({ data: { items: [row("pb", { averageCost: 2.2 })] } });
    mount("s1");
    pick(1, "pb");
    await settle();
    await waitFor(() => expect(cost().value).toBe("2.2"));
    fireEvent.change(cost(), { target: { value: "" } });
    await settle();
    expect(cost().value).toBe("");
  });

  it("a pre-filled cost follows a product switch: Alpha's box cost gives way to Bravo's", async () => {
    mockGet.mockResolvedValue({
      data: { items: [row("pa", { averageCost: 2.2 }), row("pb", { averageCost: 2.2 })] },
    });
    mount("s1");
    pick(1, "pa");
    await settle();
    await waitFor(() => expect(cost().value).toBe("26.4"));
    pick(1, "pb");
    await settle();
    await waitFor(() => expect(cost().value).toBe("2.2"));
  });

  it("a typed cost survives a product switch", async () => {
    mockGet.mockResolvedValue({
      data: { items: [row("pa", { averageCost: 2.2 }), row("pb", { averageCost: 2.2 })] },
    });
    mount("s1");
    pick(1, "pa");
    await settle();
    await waitFor(() => expect(cost().value).toBe("26.4"));
    fireEvent.change(cost(), { target: { value: "30" } });
    pick(1, "pb");
    await settle();
    expect(cost().value).toBe("30");
  });

  it("a cleared cost stays cleared after an earlier row is removed", async () => {
    mockGet.mockResolvedValue({ data: { items: [row("pb", { averageCost: 2.2 })] } });
    mount("s1");
    pick(1, "pb");
    fireEvent.click(screen.getByRole("button", { name: /Add Row/ }));
    pick(2, "pb");
    await settle();
    await waitFor(() => expect(cost(1).value).toBe("2.2"));
    fireEvent.change(cost(1), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Remove line 1" }));
    await settle();
    expect(cost(0).value).toBe("");
  });
});

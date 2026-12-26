import * as React from "react";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import VendorBillDetailPage from "./page";

/**
 * W-2135 PR-A2: the bill edit screen never saves a blank cost as 0. Saving with a cleared cost is refused on the
 * screen and nothing is sent, the same rule as New bill. `apiClient` is mocked at the module boundary.
 */
jest.mock("@/components/SearchableProductPicker", () => ({
  SearchableProductPicker: ({
    onChange,
  }: {
    onChange: (id: string, p: { id: string; name: string; unitsPerBox?: number }) => void;
  }) => (
    <>
      <button onClick={() => onChange("p2", { id: "p2", name: "Acme Bag" })}>pick single</button>
      <button onClick={() => onChange("p3", { id: "p3", name: "Acme Crate", unitsPerBox: 12 })}>
        pick twelve
      </button>
    </>
  ),
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));

const bill = {
  id: "bill-1",
  billNumber: "BILL-000001",
  supplierId: "sup-1",
  supplier: { id: "sup-1", name: "Acme Supply" },
  status: "DRAFT",
  billDate: "2026-12-01",
  dueDate: "2026-12-31",
  totalOwed: 40,
  totalPaid: 0,
  items: [{ id: "i1", description: "Acme Cola", qty: 1, unitCost: 40, productId: "p1" }],
  payments: [],
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
};

const mockPatch = jest.fn();
const mockGet = jest.fn((url: string) => {
  if (url === "/vendor-bills/bill-1") return Promise.resolve({ data: bill });
  return Promise.resolve({ data: [] });
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockGet(url),
    post: jest.fn(),
    patch: (...a: unknown[]) => mockPatch(...a),
    put: (...a: unknown[]) => mockPatch(...a),
    delete: jest.fn(),
  },
}));

describe("VendorBillDetailPage edit: blank cost (W-2135 PR-A2)", () => {
  it("refuses Save with a blank cost and sends nothing; a typed cost saves", async () => {
    mockPatch.mockResolvedValue({ data: bill });
    renderWithProviders(<VendorBillDetailPage />);
    fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
    const cost = (await screen.findAllByRole("spinbutton")).find(
      (el) => (el as HTMLInputElement).value === "40",
    ) as HTMLInputElement;
    fireEvent.change(cost, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    expect(await screen.findByText("Cost is required.")).toBeInTheDocument();
    expect(mockPatch).not.toHaveBeenCalled();

    fireEvent.change(cost, { target: { value: "41" } });
    expect(screen.queryByText("Cost is required.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
  });
});

describe("VendorBillDetailPage edit: case hint (W-2347)", () => {
  const PRODUCTS = [
    { id: "p1", unitsPerBox: 30, pricePerUnit: "6" },
    { id: "p3", unitsPerBox: 12, pricePerUnit: "6" },
  ];

  async function edit(line: { qty: number; unitCost: number }) {
    const saved = { ...bill, items: [{ ...bill.items[0], ...line }] };
    mockGet.mockImplementation((url: string) => {
      if (url === "/vendor-bills/bill-1") return Promise.resolve({ data: saved });
      // Every line's product is read in one call: GET /products?ids=.
      if (url === "/products") return Promise.resolve({ data: { data: PRODUCTS } as never });
      return Promise.resolve({ data: [] });
    });
    mockPatch.mockClear();
    mockPatch.mockResolvedValue({ data: saved });
    renderWithProviders(<VendorBillDetailPage />);
    fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
  }
  const tap = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Use cases of 30" }));
  };
  const packBox = () =>
    screen.getByTitle("Units per case. Leave blank when the line is priced per unit.");
  async function save() {
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
    return mockPatch.mock.calls[0][1];
  }

  it("a saved line with no Pcs/case offers the case size; the tap is saved", async () => {
    await edit({ qty: 1, unitCost: 40 });
    await tap();
    expect((await save()).items[0].packSize).toBe(30);
  });

  it("a tapped pack leaves with its product: a single-piece one is sent with no pack", async () => {
    await edit({ qty: 15, unitCost: 30 });
    await tap();
    fireEvent.click(screen.getByRole("button", { name: "pick single" }));
    const item = (await save()).items[0];
    expect(item).toMatchObject({ productId: "p2", qty: 15, unitCost: 30 });
    expect(item.packSize).toBeUndefined();
  });

  it("a 12-a-case product after the tap is judged fresh, as without the tap", async () => {
    await edit({ qty: 15, unitCost: 30 });
    await tap();
    fireEvent.click(screen.getByRole("button", { name: "pick twelve" }));
    expect(await screen.findByText(/comes 12 to a case/)).toBeInTheDocument();
    const item = (await save()).items[0];
    expect(item).toMatchObject({ productId: "p3", qty: 15, unitCost: 30 });
    expect(item.packSize).toBeUndefined();
  });

  it.each([31, 7.99])("15 at %s: the tap saves what typing 30 does", async (unitCost) => {
    const run = async (fill: () => Promise<void> | void) => {
      await edit({ qty: 15, unitCost });
      await screen.findByRole("button", { name: "Use cases of 30" });
      await fill();
      const body = await save();
      cleanup();
      return body;
    };
    const tapped = await run(tap);
    const typed = await run(() => {
      fireEvent.change(packBox(), { target: { value: "30" } });
    });
    expect(tapped).toEqual(typed);
    expect(tapped.items[0]).toMatchObject({ qty: 15, unitCost, packSize: 30 });
  });
});

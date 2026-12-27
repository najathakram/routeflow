import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import VendorBillDetailPage from "./page";

/** W-3180/W-3181 on a saved draft: the saved cost stays; cases are asked only when the order is read. */

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));

const COLA = { id: "p30", name: "Acme Cola", unitsPerBox: 30, pricePerUnit: "6", averageCost: "1" };
const bill = {
  id: "bill-1",
  billNumber: "BILL-000001",
  supplierId: "sup-1",
  supplier: { id: "sup-1", name: "Acme Supply" },
  status: "DRAFT",
  billDate: "2026-12-01",
  dueDate: "2026-12-31",
  totalOwed: 450,
  totalPaid: 0,
  payments: [],
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
};
const mockPatch = jest.fn();
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockGet(url),
    post: jest.fn(),
    patch: (...a: unknown[]) => mockPatch(...a),
    put: (...a: unknown[]) => mockPatch(...a),
    delete: jest.fn(),
  },
}));

const PO_URL = "/inventory/purchase-orders/po1";
async function edit(line: object, po?: () => Promise<unknown>) {
  const saved = {
    ...bill,
    ...(po ? { purchaseOrder: { id: "po1", poNumber: "PO-1" } } : {}),
    items: [{ id: "i1", description: "Acme Cola", productId: "p30", qty: 15, ...line }],
  };
  mockGet.mockImplementation((url: string) => {
    if (url === "/vendor-bills/bill-1") return Promise.resolve({ data: saved });
    if (url === "/products") return Promise.resolve({ data: { data: [COLA] } });
    if (url === PO_URL && po) return po();
    return Promise.resolve({ data: [] });
  });
  mockPatch.mockClear();
  mockPatch.mockResolvedValue({ data: saved });
  renderWithProviders(<VendorBillDetailPage />);
  fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
}
const named = (name: string) => new RegExp(`^${name}(,|$)`);
const tap = async (name: string) =>
  fireEvent.click(await screen.findByRole("button", { name: named(name) }));
async function save() {
  fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
  await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
  return mockPatch.mock.calls[0][1].items[0];
}
const offer = () => screen.queryByRole("button", { name: "Use cases of 30" });
const settle = () => new Promise((r) => setTimeout(r, 30));
const order = (qtyOrdered: string) => () =>
  Promise.resolve({ data: { id: "po1", items: [{ productId: "p30", qtyOrdered }] } });

describe("qa- saved draft bill: the line says what it books", () => {
  it("e: with no order, a saved case line taps to 15 pieces at the saved cost, and back", async () => {
    await edit({ qty: 15, unitCost: 30, packSize: 30 });
    await tap("15 pieces");
    await tap("15 cases");
    await tap("15 pieces");
    expect(await save()).toMatchObject({ qty: 15, unitCost: 30, packSize: 1 });
  });

  it("e: a saved 'by the piece' line opens as such, asks nothing and saves its 1", async () => {
    await edit({ unitCost: 30, packSize: 1 });
    await screen.findByDisplayValue("1");
    await settle();
    expect(offer()).not.toBeInTheDocument();
    expect(await save()).toMatchObject({ packSize: 1 });
  });

  it.each([
    ["allows 450", order("450"), true],
    ["allows 15", order("15"), false],
    ["is still loading", () => new Promise(() => {}), false],
    ["may not be read", () => Promise.reject({ response: { status: 403 } }), true],
    ["cannot be read", () => Promise.reject(new Error("offline")), true],
  ])("d: a linked order that %s", async (_name, po, offered) => {
    await edit({ unitCost: 30 }, po);
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith(PO_URL));
    await settle();
    expect(!!offer()).toBe(offered);
    expect(await save()).toMatchObject({ qty: 15, unitCost: 30 });
  });

  it("d: the case line's own words need no order", async () => {
    await edit({ unitCost: 30, packSize: 30 }, () => new Promise(() => {}));
    expect(await screen.findByText("15 cases = 450 pieces", { exact: false })).toBeVisible();
  });

  it("d: an order's case line has no pieces button until a cost is typed, then there and back", async () => {
    await edit({ qty: 2, unitCost: 30, packSize: 30 }, order("60"));
    expect(await screen.findByText("2 cases = 60 pieces", { exact: false })).toBeVisible();
    expect(screen.queryByRole("button", { name: named("2 pieces") })).not.toBeInTheDocument();
    // The pack box reads 30 too: the cost box is the one with 4-decimal steps.
    const boxes = screen.getAllByDisplayValue("30");
    fireEvent.change(
      boxes.find((el) => el.getAttribute("step") === "0.0001")!,
      {
        target: { value: "1" },
      },
    );
    await tap("2 pieces");
    await tap("2 cases");
    expect(await save()).toMatchObject({ qty: 2, unitCost: 1, packSize: 30 });
  });

  it.each([{ unitLabel: "lot" }, { familyGroupId: "g1" }])(
    "g: a lot or locked line is silent (%o)",
    async (x) => {
      await edit({ unitCost: 30, packSize: 30, ...x });
      await settle();
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    },
  );
});

describe("qa- saved draft bill: the pack box", () => {
  it("a new line's filled cost follows a case size typed back after the tap", async () => {
    COLA.pricePerUnit = "36"; // at 6 the pick reads 30.00 a case as suspect and leaves the cost blank
    await edit({ unitCost: 30, packSize: 30 });
    fireEvent.click(screen.getByRole("button", { name: /add item/i }));
    const pickers = screen.getAllByPlaceholderText(/Search products/);
    fireEvent.focus(pickers[pickers.length - 1]);
    fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Cola/ }));
    const last = (label: string) => {
      const all = screen.getAllByText(label, { selector: "label" });
      return all[all.length - 1].parentElement!.querySelector("input")!;
    };
    fireEvent.change(last("Qty"), { target: { value: "10" } });
    await tap("10 pieces");
    fireEvent.change(last("Pcs/case"), { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
    expect(mockPatch.mock.calls[0][1].items[1]).toMatchObject({
      qty: 10,
      unitCost: 30,
      packSize: 30,
    });
  });

  it("says the count that is saved for a part of a piece in Pcs/case", async () => {
    await edit({ unitCost: 30, packSize: 30 });
    fireEvent.change(screen.getAllByDisplayValue("30")[0], { target: { value: "2.5" } });
    expect(await screen.findByText("15 cases = 30 pieces", { exact: false })).toBeVisible();
    expect(await save()).toMatchObject({ packSize: 2 });
  });
});

describe("qa- saved draft bill: a new line's case size typed over before the tap", () => {
  it.each([
    ["12", "30", 30],
    ["3", "30", 30],
    ["6", "12", 12],
    ["12", "12", 12],
  ])("%s, pieces, then %s", async (before, after, cost) => {
    COLA.pricePerUnit = "36";
    await edit({ unitCost: 30, packSize: 30 });
    fireEvent.click(screen.getByRole("button", { name: /add item/i }));
    const pickers = screen.getAllByPlaceholderText(/Search products/);
    fireEvent.focus(pickers[pickers.length - 1]);
    fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Cola/ }));
    const type = (label: string, value: string) => {
      const all = screen.getAllByText(label, { selector: "label" });
      fireEvent.change(all[all.length - 1].parentElement!.querySelector("input")!, {
        target: { value },
      });
    };
    type("Qty", "10");
    type("Pcs/case", before);
    await tap("10 pieces");
    type("Pcs/case", after);
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
    expect(mockPatch.mock.calls[0][1].items[1]).toMatchObject({
      qty: 10,
      unitCost: cost,
      packSize: Number(after),
    });
  });
});

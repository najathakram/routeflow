import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import VendorBillDetailPage from "./page";

/** W-3180/W-3181 on a saved draft: the saved cost stays; cases are asked only when the order is read. */

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));

const COLA = { id: "p30", unitsPerBox: 30, pricePerUnit: "6", averageCost: "1" };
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
const tap = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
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
  it("e: a saved case line taps to 15 pieces at the saved cost, and back", async () => {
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
    ["may not be read", () => Promise.reject({ response: { status: 403 } }), false],
  ])("d: a linked order that %s", async (_name, po, offered) => {
    await edit({ unitCost: 30 }, po);
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith(PO_URL));
    await settle();
    expect(!!offer()).toBe(offered);
    expect(await save()).toMatchObject({ qty: 15, unitCost: 30 });
  });

  it("d: the case line's own words need no order", async () => {
    await edit({ unitCost: 30, packSize: 30 }, () => new Promise(() => {}));
    expect(await screen.findByRole("button", { name: "15 pieces" })).toBeInTheDocument();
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

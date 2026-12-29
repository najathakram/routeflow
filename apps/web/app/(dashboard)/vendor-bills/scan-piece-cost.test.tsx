import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import VendorBillDetailPage from "./[id]/page";
import VendorBillsPage from "./page";

/** W-3581: a scanned piece that may hold a box's cost gets a question; no cost changes. */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams("tab=inventory"),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));

const note = (cost: string, pieces = "1 piece", box = 12) =>
  `Check the bill: is ${cost} for ${pieces} or for a box of ${box}? This line needs the cost for ${pieces}.`;
const NOTE = note("$47.00");
const ASK = "Type the cost per case from the bill.";
// 12 a box at 48.00; the stored cost, 47.00, is a whole box's.
const COLA = {
  id: "p12",
  name: "Acme Cola",
  unit: "piece",
  isActive: true,
  unitsPerBox: 12,
  standardCost: "47",
  pricePerUnit: "48",
};
const BAG = {
  ...COLA,
  id: "p6",
  name: "Acme Bag",
  unitsPerBox: 6,
  standardCost: "2",
  pricePerUnit: "18",
};
const draft = {
  id: "bill-1",
  billNumber: "BILL-000001",
  supplierId: "s1",
  supplier: { id: "s1", name: "Acme Supply" },
  status: "DRAFT",
  billDate: "2026-12-01",
  dueDate: "2026-12-31",
  totalOwed: 40,
  items: [{ id: "i1", description: "Acme fee", qty: 1, unitCost: 40 }],
  payments: [],
};
const ORDER = {
  id: "po1",
  poNumber: "PO-1",
  status: "SENT",
  items: [{ productId: "p12", qtyOrdered: 48, unitCost: 3.9 }],
};
let mockProduct: object;
let mockDraft: object;
let mockOrder: object;
const mockOrders = { data: [ORDER] };
const mockSend = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => {
      const level = /^\/products\/barcode\/(.+)$/.exec(url)?.[1];
      if (level)
        return Promise.resolve({ data: { ...mockProduct, scanMatch: { levels: [level] } } });
      if (url === "/vendor-bills/bill-1") return Promise.resolve({ data: mockDraft });
      return Promise.resolve({ data: url === "/products" ? { data: [mockProduct, BAG] } : [] });
    },
    post: (...a: unknown[]) => mockSend(...a),
    patch: (...a: unknown[]) => mockSend(...a),
    put: (...a: unknown[]) => mockSend(...a),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/api/vendor-bills", () => ({
  ...jest.requireActual("@/lib/api/vendor-bills"),
  useVendorBills: () => ({
    data: { data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 1, needsMappingCount: 0 } },
    isLoading: false,
    isError: false,
  }),
}));
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useSuppliers: () => ({ data: [{ id: "s1", name: "Acme Supply" }] }),
  usePurchaseOrders: () => ({ data: mockOrders }),
  usePurchaseOrder: () => mockOrder,
}));
beforeEach(() => {
  mockProduct = COLA;
  mockDraft = draft;
  mockOrder = { data: undefined };
  mockSend.mockReset().mockResolvedValue({ data: draft });
});

const settle = () => act(() => new Promise<void>((done) => setTimeout(done, 0)));
async function openNew() {
  renderWithProviders(<VendorBillsPage />);
  fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
  const d = await screen.findByRole("dialog", { name: /New supplier bill/ });
  fireEvent.change(within(d).getAllByRole("combobox")[0], { target: { value: "s1" } });
  fireEvent.change(within(d).getByLabelText("Due date"), { target: { value: "2026-12-30" } });
}
async function openDraft() {
  renderWithProviders(<VendorBillDetailPage />);
  fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
}
async function scan(level: "UNIT" | "BOX") {
  const box = screen.getByPlaceholderText(/Scan barcode/);
  fireEvent.change(box, { target: { value: level } });
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => expect(screen.queryByText("Looking up…")).toBeNull());
  await settle();
}
/** Pcs/case and cost of the last line: the scanned one. */
const boxes = () => (screen.getAllByRole("spinbutton") as HTMLInputElement[]).slice(-2);
const shown = () => boxes().map((b) => b.value);
const type = (box: HTMLElement, value: string) => fireEvent.change(box, { target: { value } });
async function sent(save: RegExp) {
  fireEvent.click(screen.getByRole("button", { name: save }));
  // The bill itself: the page may post other things beside it.
  const bills = () => mockSend.mock.calls.filter(([, body]) => body?.items);
  await waitFor(() => expect(bills()).toHaveLength(1));
  return bills()[0][1].items.at(-1);
}

const ask = () => screen.queryByText(/or for a box of/);
const fee = draft.items[0];
const cola = { ...fee, id: "i2", productId: "p12", description: "Acme Cola", unitCost: 47 };
const onOrder = { purchaseOrder: { id: "po1", poNumber: "PO-1" } };
describe.each([
  ["New bill", openNew, /^create bill$/i],
  ["a saved draft", openDraft, /save changes/i],
])("%s", (_name, open, save) => {
  it("a scanned piece keeps and sends 47.00, with the note", async () => {
    await open();
    await scan("UNIT");
    expect(shown()).toEqual(["", "47.0000"]);
    expect(screen.getByText(NOTE)).toBeVisible();
    const line = await sent(save);
    expect(line).toMatchObject({ productId: "p12", qty: 1, unitCost: 47 });
    expect(line.packSize).toBeUndefined();
  });

  it("a cost typed on the scanned line stays, and the question goes", async () => {
    await open();
    await scan("UNIT");
    type(boxes()[1], "4.1");
    type(boxes()[0], "24");
    expect(shown()).toEqual(["24", "4.1"]);
    expect(ask()).toBeNull();
  });

  it("Use cases of 12: 47.00 for 12 is sent and the question goes", async () => {
    await open();
    await scan("UNIT");
    fireEvent.click(await screen.findByRole("button", { name: "Use cases of 12" }));
    expect(ask()).toBeNull();
    expect(await sent(save)).toMatchObject({ unitCost: 47, packSize: 12 });
  });

  it("Pcs/case 12 says nothing; 1 and 24 ask; 47.00 is kept and sent", async () => {
    await open();
    await scan("UNIT");
    type(boxes()[0], "12");
    expect(shown()).toEqual(["12", "47.0000"]);
    expect(ask()).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: /^1 piece(,|$)/ }));
    expect(shown()).toEqual(["1", "47.0000"]);
    expect(screen.getByText(NOTE)).toBeVisible();
    type(boxes()[0], "24");
    expect(shown()).toEqual(["24", "47.0000"]);
    expect(screen.getByText(note("$47.00", "24 pieces"))).toBeVisible();
    expect(await sent(save)).toMatchObject({ qty: 1, unitCost: 47, packSize: 24 });
  });

  it("an average only part wrong is asked about, and kept", async () => {
    mockProduct = { ...COLA, standardCost: "12.53" };
    await open();
    await scan("UNIT");
    expect(shown()[1]).toBe("12.5300");
    expect(screen.getByText(note("$12.53"))).toBeVisible();
  });

  it("a typed cost, the same 47.00 too, gets no note", async () => {
    await open();
    await scan("UNIT");
    type(boxes()[1], "47");
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it("a case code still asks for the cost, and only that", async () => {
    await open();
    await scan("BOX");
    expect(shown()).toEqual(["12", ""]);
    expect(screen.getByText(ASK)).toBeVisible();
    expect(ask()).toBeNull();
  });

  it.each([
    ["no cost to see", { standardCost: undefined }, ""],
    ["a good cost", { standardCost: "3.9" }, "3.9000"],
    ["no box price", { pricePerUnit: null }, "47.0000"],
    ["no pack size", { unitsPerBox: null }, "47.0000"],
  ])("%s: filled as before, no note", async (_n, more, cost) => {
    mockProduct = { ...COLA, ...more };
    await open();
    await scan("UNIT");
    expect(shown()[1]).toBe(cost);
    expect(ask()).toBeNull();
  });

  it("beside a -10.00 line the piece stays 47.00", async () => {
    await open();
    await scan("UNIT");
    fireEvent.click(screen.getByRole("button", { name: /add (line )?item/i }));
    type(boxes()[1], "-10");
    expect(screen.getByText(open === openNew ? "Total: $37.00" : "Total: $77.00")).toBeVisible();
    expect(screen.getByText(NOTE)).toBeVisible();
  });
});

it("a price entered per piece: asks, claims nothing", async () => {
  mockProduct = { ...COLA, standardCost: "3.9", pricePerUnit: "5" };
  await openNew();
  await scan("UNIT");
  expect(screen.getByText(note("$3.90"))).toBeVisible();
  expect(shown()).toEqual(["", "3.9000"]);
});

it.each([
  ["can be read", { data: ORDER }],
  ["is refused", { data: undefined, isError: true }],
  ["is still loading", { data: undefined }],
])("a saved draft whose order %s", async (_name, order) => {
  mockDraft = { ...draft, ...onOrder };
  mockOrder = order;
  await openDraft();
  await scan("UNIT");
  expect(shown()).toEqual(["", "47.0000"]);
  expect(screen.getByText(NOTE)).toBeVisible();
});

it.each([
  ["without an order", {}],
  ["on an order", onOrder],
])("a line saved at 47.00 %s: no note, and sent as saved", async (_name, more) => {
  mockDraft = { ...draft, items: [fee, cola], ...more };
  mockOrder = { data: ORDER };
  await openDraft();
  await settle();
  type(boxes()[0], "24");
  expect(screen.queryByText(NOTE)).toBeNull();
  expect(await sent(/save changes/i)).toMatchObject({ unitCost: 47, packSize: 24 });
});

it("a saved draft: its freight line taken out leaves the scanned piece at 47.00", async () => {
  await openDraft();
  await scan("UNIT");
  fireEvent.click(screen.getAllByTitle("Remove line")[0]);
  expect(await sent(/save changes/i)).toMatchObject({ productId: "p12", unitCost: 47 });
});

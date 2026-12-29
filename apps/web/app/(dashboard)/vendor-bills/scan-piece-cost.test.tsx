import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import VendorBillDetailPage from "./[id]/page";
import VendorBillsPage from "./page";

/** W-3581: a scanned piece that holds a box's cost gets a note and a button; no cost changes by itself. */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams("tab=inventory"),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));

const NOTE = "$47.00 looks like the cost of a box of 12.";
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
      return Promise.resolve({ data: url === "/products" ? { data: [mockProduct] } : [] });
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

const use = () => screen.queryByRole("button", { name: /^Use \$/ });
const press = (label: string) =>
  fireEvent.click(screen.getByRole("button", { name: `${label}, Acme Cola` }));
const fee = draft.items[0];
const cola = { ...fee, id: "i2", productId: "p12", description: "Acme Cola", unitCost: 47 };
const onOrder = { purchaseOrder: { id: "po1", poNumber: "PO-1" } };
const link = (id: string) =>
  type(screen.getByRole("option", { name: "PO-1" }).closest("select")!, id);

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

  it("the button sets the cost of one piece as a typed one, and the note goes", async () => {
    await open();
    await scan("UNIT");
    press("Use $3.92 for 1 piece");
    expect(shown()).toEqual(["", "3.9167"]);
    expect(boxes()[1]).toHaveFocus();
    expect(screen.queryByText(NOTE)).toBeNull();
    type(boxes()[0], "24");
    expect(shown()).toEqual(["24", "3.9167"]);
    expect(use()).toBeNull();
    type(boxes()[0], "");
    await scan("UNIT"); // one more of the same
    const line = await sent(save);
    expect(line).toMatchObject({ qty: 2, unitCost: 3.9167 });
    expect(line.packSize).toBeUndefined();
  });

  it("Pcs/case 12 is right and says nothing; 24 offers 94.00; cleared offers one piece", async () => {
    await open();
    await scan("UNIT");
    type(boxes()[0], "12");
    expect(shown()).toEqual(["12", "47.0000"]);
    expect(screen.queryByText(NOTE)).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: /^1 piece(,|$)/ }));
    expect(shown()).toEqual(["1", "47.0000"]);
    expect(use()).toHaveTextContent("Use $3.92 for 1 piece");
    type(boxes()[0], "24");
    expect(shown()).toEqual(["24", "47.0000"]);
    press("Use $94.00 for 24 pieces");
    expect(await sent(save)).toMatchObject({ qty: 1, unitCost: 94, packSize: 24 });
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
    expect(use()).toBeNull();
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
    expect(screen.queryByText(/looks like the cost/)).toBeNull();
  });

  it("beside a -10.00 line the piece stays 47.00", async () => {
    await open();
    await scan("UNIT");
    fireEvent.click(screen.getByRole("button", { name: /add (line )?item/i }));
    type(boxes()[1], "-10");
    expect(screen.getByText(open === openNew ? "Total: $37.00" : "Total: $77.00")).toBeVisible();
    expect(use()).toHaveTextContent("Use $3.92 for 1 piece");
  });
});

it("New bill: the order picked after the scan changes the offer, never the cost", async () => {
  await openNew();
  await scan("UNIT");
  link("po1");
  expect(shown()).toEqual(["", "47.0000"]);
  expect(use()).toHaveTextContent("Use $3.90 for 1 piece");
  type(boxes()[0], "24");
  expect(use()).toHaveTextContent("Use $93.60 for 24 pieces");
  link("");
  expect(use()).toHaveTextContent("Use $94.00 for 24 pieces");
  link("po1");
  press("Use $93.60 for 24 pieces");
  expect(await sent(/^create bill$/i)).toMatchObject({ unitCost: 93.6, packSize: 24 });
});

it.each([
  ["can be read", { data: ORDER }, "Use $3.90 for 1 piece"],
  ["is refused", { data: undefined, isError: true }, null],
  ["is still loading", { data: undefined }, null],
])("a saved draft whose order %s", async (_name, order, label) => {
  mockDraft = { ...draft, ...onOrder };
  mockOrder = order;
  await openDraft();
  await scan("UNIT");
  expect(shown()).toEqual(["", "47.0000"]);
  expect(screen.getByText(NOTE)).toBeVisible();
  expect(use()?.textContent ?? null).toBe(label);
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

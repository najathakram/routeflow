import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import VendorBillDetailPage from "./[id]/page";
import VendorBillsPage from "./page";

/** W-3581: a scanned piece costs its share of a stored box cost, on New bill and on a saved draft. */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams("tab=inventory"),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));

const NOTE = "Check the bill: the product's saved cost looks too high.";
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
  totalPaid: 0,
  items: [{ id: "i1", description: "Acme fee", qty: 1, unitCost: 40 }],
  payments: [],
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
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

describe.each([
  ["New bill", openNew, /^create bill$/i],
  ["a saved draft", openDraft, /save changes/i],
])("%s", (_name, open, save) => {
  it("a scanned piece shows and sends its share, with the note", async () => {
    await open();
    await scan("UNIT");
    expect(shown()).toEqual(["", "3.9167"]);
    expect(screen.getByText(NOTE)).toBeVisible();
    expect(boxes()[1]).toHaveAccessibleDescription(NOTE);
    expect(await sent(save)).toMatchObject({ productId: "p12", qty: 1, unitCost: 3.9167 });
  });

  it("Pcs/case typed prices the case, and the way to pieces prices one again", async () => {
    await open();
    await scan("UNIT");
    type(boxes()[0], "12");
    expect(shown()).toEqual(["12", "47.0000"]);
    fireEvent.click(await screen.findByRole("button", { name: /^1 piece(,|$)/ }));
    expect(shown()).toEqual(["1", "3.9167"]);
    expect(screen.getByText(NOTE)).toBeVisible();
    fireEvent.click(await screen.findByRole("button", { name: /^1 case(,|$)/ }));
    expect(shown()).toEqual(["12", "47.0000"]);
  });

  it("a typed cost stays, and the note goes", async () => {
    await open();
    await scan("UNIT");
    type(boxes()[1], "4");
    expect(screen.queryByText(NOTE)).toBeNull();
    type(boxes()[0], "12");
    expect(shown()).toEqual(["12", "4"]);
  });

  it("a case code still asks for the cost", async () => {
    await open();
    await scan("BOX");
    expect(shown()).toEqual(["12", ""]);
    expect(screen.getByText(ASK)).toBeVisible();
  });

  it("a person who gets no cost sees none, and no note", async () => {
    mockProduct = { ...COLA, standardCost: undefined };
    await open();
    await scan("UNIT");
    expect(shown()).toEqual(["", ""]);
    expect(screen.queryByText(NOTE)).toBeNull();
  });
});

/** A saved draft with these lines, maybe on an order. */
const draftOf = (items: object[], more: object = {}) => (mockDraft = { ...draft, items, ...more });
const onOrder = { purchaseOrder: { id: "po1", poNumber: "PO-1" } };
const fee = draft.items[0];
const cola = (unitCost: number, packSize: number | null = null) => ({
  ...{ id: "i2", productId: "p12", description: "Acme Cola", qty: 1, unitCost, packSize },
});
const cost = async (save: RegExp) => (await sent(save)).unitCost;

describe("what the bill allows", () => {
  it("New bill: the order picked after the scan sets the piece cost, and taken off again it doesn't", async () => {
    await openNew();
    await scan("UNIT");
    type(boxes()[0], "24");
    const order = screen.getByRole("option", { name: "PO-1" }).closest("select")!;
    type(order, "po1");
    expect(shown()).toEqual(["24", "93.6000"]);
    type(order, "");
    expect(shown()).toEqual(["24", "94.0000"]);
    type(order, "po1");
    expect(await cost(/^create bill$/i)).toBe(93.6);
  });

  it.each([
    ["can be read", { data: ORDER }, 93.6],
    ["is refused", { data: undefined, isError: true }, 47],
  ])("a saved draft whose order %s, 24 typed", async (_name, order, now) => {
    draftOf([fee], onOrder);
    mockOrder = order;
    await openDraft();
    await scan("UNIT");
    type(boxes()[0], "24");
    expect(await cost(/save changes/i)).toBe(now);
  });

  it("New bill: beside a -10.00 line the piece keeps the stored cost", async () => {
    await openNew();
    await scan("UNIT");
    expect(screen.getByText("Total: $3.92")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /add (line )?item/i }));
    type(boxes()[1], "-10");
    expect(document.getElementById("vb-cost-0")).toHaveValue(47);
    expect(screen.getByText("Total: $37.00")).toBeVisible();
    expect(screen.getByText(NOTE)).toBeVisible();
  });

  it("a saved draft: beside a -10.00 line the piece keeps the stored cost", async () => {
    draftOf([{ ...fee, unitCost: -10 }]);
    await openDraft();
    await scan("UNIT");
    expect(screen.getByText("Total: $37.00")).toBeVisible();
    expect(screen.getByText(NOTE)).toBeVisible();
    expect(await cost(/save changes/i)).toBe(47);
  });

  it("a saved draft: its freight line taken out keeps the stored cost", async () => {
    draftOf([fee]);
    await openDraft();
    await scan("UNIT");
    expect(shown()).toEqual(["", "3.9167"]);
    fireEvent.click(screen.getAllByTitle("Remove line")[0]);
    expect(screen.getByText(NOTE)).toBeVisible();
    expect(await cost(/save changes/i)).toBe(47);
  });

  it.each([
    ["one piece at its share, 12 typed", cola(3.9167), {}, "12", 47],
    ["24 on an order that can't be read, 20 typed", cola(93.6, 24), onOrder, "20", 78],
  ])("a saved line, %s", async (_name, line, more, pack, now) => {
    draftOf([line], more);
    mockOrder = { data: undefined, isError: true };
    await openDraft();
    await settle();
    expect(boxes()[1]).toHaveValue(line.unitCost);
    type(boxes()[0], pack);
    expect(await cost(/save changes/i)).toBe(now);
  });

  it("a scanned piece still offers the case", async () => {
    await openNew();
    await scan("UNIT");
    fireEvent.click(await screen.findByRole("button", { name: "Use cases of 12" }));
    expect(shown()).toEqual(["12", "47.0000"]);
  });
});

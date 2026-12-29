import { act, fireEvent, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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

const NOTE = "Is $47.00 for 1 piece or for a box of 12?";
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
const ORDER_2 = {
  ...ORDER,
  id: "po2",
  poNumber: "PO-2",
  items: [{ productId: "p12", qtyOrdered: 48, unitCost: 3.5 }],
};
let mockProduct: object;
let mockDraft: object;
let mockOrder: object;
const mockOrders = { data: [ORDER, ORDER_2] };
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
  mockTouch = false;
  mockProduct = COLA;
  mockDraft = draft;
  mockOrder = { data: undefined };
  mockSend.mockReset().mockResolvedValue({ data: draft });
});

let mockTouch = false;
jest.mock("@/lib/touch-first", () => ({
  ...jest.requireActual("@/lib/touch-first"),
  isTouchFirst: () => mockTouch,
}));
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

const use = () => screen.queryByRole("button", { name: /^For the box: use/ });
const press = (label: string) =>
  fireEvent.click(screen.getByRole("button", { name: `For the box: use ${label}, Acme Cola` }));
const tap = async (name: RegExp) => fireEvent.click(await screen.findByRole("button", { name }));
async function pickBag() {
  fireEvent.focus(screen.getAllByDisplayValue("Acme Cola").at(-1)!);
  const bag = await screen.findByRole("option", { name: /Acme Bag/ });
  fireEvent.mouseDown(bag);
  fireEvent.click(bag);
  await settle();
}
const scanBox = () => screen.getByPlaceholderText(/Scan barcode/);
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

  it("the button sets the piece cost, Pcs/case changes it, and the note goes", async () => {
    await open();
    await scan("UNIT");
    press("$3.92");
    expect(shown()).toEqual(["", "3.9167"]);
    expect(use()).toBeNull();
    for (const [pack, cost] of [
      ["12", "47.0000"],
      ["24", "94.0000"],
      ["5", "19.5833"],
      ["", "3.9167"],
    ]) {
      type(boxes()[0], pack);
      expect(shown()).toEqual([pack, cost]);
      expect(use()).toBeNull();
    }
    await scan("UNIT"); // one more of the same
    const line = await sent(save);
    expect(line).toMatchObject({ qty: 2, unitCost: 3.9167 });
    expect(line.packSize).toBeUndefined();
  });

  it("pressed at 1 piece after 12, then 1 case: 47.00 for 12", async () => {
    await open();
    await scan("UNIT");
    type(boxes()[0], "12");
    await tap(/^1 piece(,|$)/);
    press("$3.92");
    expect(shown()).toEqual(["1", "3.9167"]);
    await tap(/^1 case(,|$)/);
    expect(await sent(save)).toMatchObject({ unitCost: 47, packSize: 12 });
  });

  it("pressed at 24, then 1 piece, 1 case and 1 piece again", async () => {
    await open();
    await scan("UNIT");
    type(boxes()[0], "24");
    press("$94.00");
    await tap(/^1 piece(,|$)/);
    expect(shown()).toEqual(["1", "3.9167"]);
    await tap(/^1 case(,|$)/);
    expect(shown()).toEqual(["24", "94.0000"]);
    await tap(/^1 piece(,|$)/);
    expect((await sent(save)).unitCost).toBe(3.9167);
  });

  it("a cost typed after the press stays, whatever Pcs/case says", async () => {
    await open();
    await scan("UNIT");
    press("$3.92");
    type(boxes()[1], "4.1");
    type(boxes()[0], "24");
    expect(shown()).toEqual(["24", "4.1"]);
    await tap(/^1 piece(,|$)/);
    expect(shown()).toEqual(["1", "4.1"]);
    expect(use()).toBeNull();
  });

  it.each([
    ["at once", ""],
    ["after Pcs/case 24", "24"],
  ])("another product picked after the press, %s: its own case and cost", async (_n, pack) => {
    await open();
    await scan("UNIT");
    press("$3.92");
    if (pack) type(boxes()[0], pack);
    await pickBag();
    expect(shown()).toEqual(["6", "12.0000"]);
    type(boxes()[0], "5"); // as on master: a filled cost no one pressed stays
    expect(shown()).toEqual(["5", "12.0000"]);
  });

  it("after the press the next scan counts, and the cost stays", async () => {
    await open();
    await scan("UNIT");
    scanBox().blur();
    press("$3.92");
    await waitFor(() => expect(scanBox()).toHaveFocus());
    await scan("BOX");
    expect(shown()).toEqual(["12", ""]);
    expect(screen.getByDisplayValue("3.9167")).toBeVisible();
  });

  it.each([
    ["with the cursor in the scan box keeps it there", true],
    ["with no cursor places none", false],
  ])("on a touch device a tap %s", async (_n, held) => {
    const user = userEvent.setup();
    await open();
    await scan("UNIT");
    await act(() => new Promise<void>((done) => setTimeout(done, 80))); // the scan's own refocus
    act(() => (held ? scanBox().focus() : scanBox().blur()));
    mockTouch = true;
    await user.click(screen.getByRole("button", { name: "For the box: use $3.92, Acme Cola" }));
    await act(() => new Promise<void>((done) => setTimeout(done, 80)));
    expect(shown()).toEqual(["", "3.9167"]);
    if (held) expect(scanBox()).toHaveFocus();
    else expect(scanBox()).not.toHaveFocus();
    expect(boxes()[1]).not.toHaveFocus();
  });

  it("Pcs/case 12 is right and says nothing; 24 offers 94.00; cleared offers one piece", async () => {
    await open();
    await scan("UNIT");
    type(boxes()[0], "12");
    expect(shown()).toEqual(["12", "47.0000"]);
    expect(screen.queryByText(NOTE)).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: /^1 piece(,|$)/ }));
    expect(shown()).toEqual(["1", "47.0000"]);
    expect(use()).toHaveTextContent("For the box: use $3.92");
    type(boxes()[0], "24");
    expect(shown()).toEqual(["24", "47.0000"]);
    expect(screen.getByText("Is $47.00 for 24 pieces or for a box of 12?")).toBeVisible();
    press("$94.00");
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
    ["an average only part wrong", { standardCost: "12.53" }, "12.5300"],
    ["no box price", { pricePerUnit: null }, "47.0000"],
    ["no pack size", { unitsPerBox: null }, "47.0000"],
  ])("%s: filled as before, no note", async (_n, more, cost) => {
    mockProduct = { ...COLA, ...more };
    await open();
    await scan("UNIT");
    expect(shown()[1]).toBe(cost);
    expect(screen.queryByText(/or for a box of/)).toBeNull();
  });

  it("beside a -10.00 line the piece stays 47.00", async () => {
    await open();
    await scan("UNIT");
    fireEvent.click(screen.getByRole("button", { name: /add (line )?item/i }));
    type(boxes()[1], "-10");
    expect(screen.getByText(open === openNew ? "Total: $37.00" : "Total: $77.00")).toBeVisible();
    expect(use()).toHaveTextContent("For the box: use $3.92");
  });
});

it("New bill: the order picked after the scan changes the offer, never the cost", async () => {
  await openNew();
  await scan("UNIT");
  link("po1");
  expect(shown()).toEqual(["", "47.0000"]);
  expect(use()).toHaveTextContent("For the box: use $3.90");
  type(boxes()[0], "24");
  expect(use()).toHaveTextContent("For the box: use $93.60");
  link("");
  expect(use()).toHaveTextContent("For the box: use $94.00");
  link("po1");
  press("$93.60");
  expect(await sent(/^create bill$/i)).toMatchObject({ unitCost: 93.6, packSize: 24 });
});

it("New bill: an order linked, changed or taken off after the press leaves the pressed cost", async () => {
  await openNew();
  await scan("UNIT");
  press("$3.92");
  for (const id of ["po1", "po2", ""]) {
    link(id);
    expect(shown()).toEqual(["", "3.9167"]);
  }
  type(boxes()[0], "24");
  expect(shown()).toEqual(["24", "94.0000"]);
});

it("New bill: pressed with an order, Pcs/case follows the order's piece cost", async () => {
  await openNew();
  await scan("UNIT");
  link("po1");
  press("$3.90");
  type(boxes()[0], "24");
  expect(shown()).toEqual(["24", "93.6000"]);
  link("");
  expect(shown()).toEqual(["24", "93.6000"]);
});

it("a price entered per piece: asks, claims nothing", async () => {
  mockProduct = { ...COLA, standardCost: "3.9", pricePerUnit: "5" };
  await openNew();
  await scan("UNIT");
  expect(screen.getByText("Is $3.90 for 1 piece or for a box of 12?")).toBeVisible();
  expect(shown()).toEqual(["", "3.9000"]);
});

it.each([
  ["can be read", { data: ORDER }, "For the box: use $3.90"],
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

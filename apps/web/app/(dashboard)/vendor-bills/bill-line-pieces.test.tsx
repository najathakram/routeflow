import { screen, within, fireEvent, waitFor, renderWithProviders } from "@/test-utils/render";
import VendorBillsPage from "./page";

/** W-3180/W-3181: a case line says what it books, with one tap to pieces and one back; cases fit the order. */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams(mockQuery),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (...a: unknown[]) => mockGet(...a), post: jest.fn() },
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

// 30 a case at 30.00, so one piece costs 1.00 and sells at 1.20.
const COLA = {
  id: "p30",
  name: "Acme Cola",
  unit: "piece",
  unitsPerBox: 30,
  averageCost: "1",
  pricePerUnit: "36",
};
const BAG = { id: "p1", name: "Acme Bag", unit: "piece", averageCost: "2.5", unitsPerBox: 1 };
// Its average is really a case cost: the case cost is left blank (the 2x rule).
const ODD = { ...COLA, id: "p9", name: "Acme Odd", averageCost: "40" };
// No selling price: the ask cannot tell a piece price from a case price, so it asks.
const TONIC = { ...COLA, id: "p7", name: "Acme Tonic", pricePerUnit: null };
const PRODUCTS = [COLA, BAG, ODD, TONIC];
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: PRODUCTS } }),
}));
const mockCreateBill = jest.fn();
jest.mock("@/lib/api/vendor-bills", () => ({
  ...jest.requireActual("@/lib/api/vendor-bills"),
  useVendorBills: () => ({
    data: { data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 1, needsMappingCount: 0 } },
    isLoading: false,
    isError: false,
  }),
  useCreateVendorBill: () => ({ mutate: mockCreateBill, isPending: false }),
  useBulkDeleteVendorBills: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
let mockOrders: unknown[] = [];
let mockFromPo: unknown;
let mockQuery = "tab=inventory";
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useSuppliers: () => ({ data: [{ id: "s1", name: "Acme Supply" }] }),
  usePurchaseOrders: () => ({ data: { data: mockOrders } }),
  usePurchaseOrder: (id: string | null) => ({ data: id ? mockFromPo : undefined }),
}));

beforeEach(() => {
  jest.clearAllMocks();
  mockOrders = [];
  mockQuery = "tab=inventory";
  mockGet.mockImplementation((url: string) =>
    Promise.resolve({ data: url === "/products" ? { data: PRODUCTS } : {} }),
  );
});

async function open() {
  renderWithProviders(<VendorBillsPage />);
  fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
  const dialog = await screen.findByRole("dialog", { name: /New supplier bill/ });
  fireEvent.change(within(dialog).getAllByRole("combobox")[0], { target: { value: "s1" } });
  fireEvent.change(within(dialog).getByLabelText("Due date"), { target: { value: "2026-12-30" } });
  return dialog;
}
async function pick(dialog: HTMLElement, name: string) {
  const box = within(dialog).getByPlaceholderText(/Search product/);
  fireEvent.focus(box);
  fireEvent.mouseDown(await screen.findByRole("option", { name: new RegExp(name) }));
}
const qty = (d: HTMLElement, value: string) =>
  fireEvent.change(within(d).getByLabelText(/^Qty/), { target: { value } });
const typeCost = (d: HTMLElement, value: string) =>
  fireEvent.change(within(d).getByLabelText(/Cost \(\$\)/), { target: { value } });
const named = (name: string) => new RegExp(`^${name}(,|$)`);
const tap = async (d: HTMLElement, name: string) =>
  fireEvent.click(await within(d).findByRole("button", { name: named(name) }));
const pack = (d: HTMLElement, value: string) =>
  fireEvent.change(within(d).getByLabelText("Pcs/case"), { target: { value } });
function sent(d: HTMLElement) {
  mockCreateBill.mockClear();
  fireEvent.click(within(d).getByRole("button", { name: "Create bill" }));
  return mockCreateBill.mock.calls[0][0].items;
}
const row = (d: HTMLElement) => [
  (within(d).getByLabelText("Pcs/case") as HTMLInputElement).value,
  (within(d).getByLabelText(/Cost \(\$\)/) as HTMLInputElement).value,
  within(d).getByText(/^(Total):/).textContent,
];
/** Product first, then 15; `cost` is typed over the filled case cost. */
async function fifteen(cost?: string) {
  const d = await open();
  await pick(d, "Acme Cola");
  qty(d, "15");
  if (cost) typeCost(d, cost);
  return d;
}

describe("qa- New supplier bill: the line says what it books (W-3180)", () => {
  it("a: a typed cost stays 30.00 and the tap books 15 pieces; untapped it books 15 cases", async () => {
    const d = await fifteen("30");
    expect(await within(d).findByText("15 cases = 450 pieces", { exact: false })).toBeVisible();
    expect(sent(d)[0]).toMatchObject({ qty: 15, unitCost: 30, packSize: 30 });
    await tap(d, "15 pieces");
    expect(row(d)).toEqual(["1", "30", "Total: $450.00"]);
    expect(within(d).getByLabelText("Unit Cost ($)")).toBeInTheDocument();
    expect(sent(d)[0]).toMatchObject({ qty: 15, unitCost: 30, packSize: 1 });
  });

  it("b: a filled cost follows the unit, per case to per piece", async () => {
    const d = await fifteen();
    await tap(d, "15 pieces");
    expect(row(d)).toEqual(["1", "1.0000", "Total: $15.00"]);
    expect(sent(d)[0]).toMatchObject({ qty: 15, unitCost: 1, packSize: 1 });
  });

  it.each([["30"], [undefined]])(
    "c: back and forth twice leaves row and payload (%s)",
    async (cost) => {
      const d = await fifteen(cost);
      await within(d).findByRole("button", { name: named("15 pieces") });
      const [start, payload] = [row(d), sent(d)];
      for (let i = 0; i < 2; i++) {
        await tap(d, "15 pieces");
        await tap(d, "15 cases");
      }
      expect(row(d)).toEqual(start);
      expect(sent(d)).toEqual(payload);
    },
  );

  it("c: one is singular, the focus stays on the button, only the fixed words are live", async () => {
    const d = await open();
    await pick(d, "Acme Cola");
    const button = await within(d).findByRole("button", { name: named("1 piece") });
    expect(within(d).getByRole("status")).toHaveTextContent(/^Booking by the case\.$/);
    button.focus();
    fireEvent.click(button);
    expect(button).toHaveFocus();
    expect(button).toHaveTextContent("1 case");
    expect(within(d).getByRole("status")).toHaveTextContent(/^Booking by the piece\.$/);
  });

  it("b: a blanked suspect cost stays blank both ways", async () => {
    const d = await open();
    await pick(d, "Acme Odd");
    await tap(d, "1 piece");
    expect(row(d)[1]).toBe("");
    await tap(d, "1 case");
    expect(row(d)[1]).toBe("");
    expect(within(d).getByText("Type the cost per case from the bill.")).toBeInTheDocument();
  });

  it("e: a case-code scan says cases; a piece-code scan says nothing", async () => {
    const d = await open();
    const scan = async (levels: string[]) => {
      mockGet.mockImplementation((url: string) =>
        Promise.resolve({
          data: url === "/products" ? { data: PRODUCTS } : { ...COLA, scanMatch: { levels } },
        }),
      );
      const input = within(d).getByPlaceholderText(/Scan barcode/);
      fireEvent.change(input, { target: { value: levels[0] } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(within(d).queryByText("Looking up…")).toBeNull());
    };
    await scan(["BOX"]);
    await tap(d, "1 piece");
    expect(row(d).slice(0, 2)).toEqual(["1", "1.0000"]);
    await tap(d, "1 case");
    expect(row(d).slice(0, 2)).toEqual(["30", "30.0000"]);
    await scan(["UNIT"]);
    expect(within(d).getAllByRole("status")).toHaveLength(1);
  });

  it("f: another product takes nothing of the tapped one", async () => {
    const d = await fifteen();
    await tap(d, "15 pieces");
    await pick(d, "Acme Bag");
    expect(row(d)).toEqual(["", "2.5000", "Total: $37.50"]);
    expect(within(d).queryByRole("status")).not.toBeInTheDocument();
    expect(sent(d)[0].packSize).toBeUndefined();
  });

  it("f: a typed cost stays on the next product, and its own case cost never replaces it", async () => {
    const d = await fifteen("30");
    await tap(d, "15 pieces");
    await pick(d, "Acme Odd");
    await tap(d, "Use cases of 30");
    expect(row(d).slice(0, 2)).toEqual(["30", "30"]);
  });
});

describe("qa- New supplier bill: cases only when the order allows them (W-3181)", () => {
  const order = (...pieces: number[]) => ({
    id: "po1",
    poNumber: "PO-1",
    status: "SENT",
    items: pieces.map((qtyOrdered) => ({ productId: "p30", qtyOrdered: String(qtyOrdered) })),
  });
  /** A linked order, then a typed cost (so no case size is filled) and the product. */
  async function linked(po: ReturnType<typeof order>) {
    mockOrders = [po];
    const d = await open();
    fireEvent.change(within(d).getByRole("option", { name: "PO-1" }).closest("select")!, {
      target: { value: "po1" },
    });
    typeCost(d, "30");
    await pick(d, "Acme Cola");
    qty(d, "15");
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/products", expect.anything()));
    await new Promise((r) => setTimeout(r, 20));
    return d;
  }
  const offer = (d: HTMLElement) => within(d).queryByRole("button", { name: "Use cases of 30" });

  it.each([
    ["15 pieces", [15], false],
    ["449 pieces", [449], false],
    ["450 pieces", [450], true],
    ["two order lines of 225", [225, 225], true],
  ])("d: an order for %s", async (_name, pieces, offered) => {
    expect(!!offer(await linked(order(...pieces)))).toBe(offered);
  });

  it("d: two bill lines of one product share what the order allows", async () => {
    const d = await linked(order(450));
    expect(offer(d)).toBeInTheDocument();
    fireEvent.click(within(d).getByRole("button", { name: /Add Item/ }));
    const boxes = within(d).getAllByPlaceholderText(/Search product/);
    fireEvent.focus(boxes[1]);
    fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Bag/ }));
    // A new product re-reads the lines' products: the ask is back once they arrive.
    expect(await within(d).findByRole("button", { name: "Use cases of 30" })).toBeInTheDocument();
    fireEvent.focus(boxes[1]);
    fireEvent.change(boxes[1], { target: { value: "Cola" } });
    fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Cola/ }));
    // Wait for the products to be read again, or "no ask" proves nothing.
    await new Promise((r) => setTimeout(r, 30));
    expect(offer(d)).not.toBeInTheDocument();
  });

  it("d: a case line on a 15-piece order taps to 15 pieces, and the way back is there", async () => {
    mockOrders = [order(15)];
    const d = await open();
    fireEvent.change(within(d).getByRole("option", { name: "PO-1" }).closest("select")!, {
      target: { value: "po1" },
    });
    await pick(d, "Acme Cola");
    qty(d, "15");
    await tap(d, "15 pieces");
    expect(offer(d)).not.toBeInTheDocument();
    await tap(d, "15 cases");
    expect(row(d)[0]).toBe("30");
  });
});

describe("qa- New supplier bill from an order: its price is kept", () => {
  it("a case line keeps 30.00 and offers no pieces until the person prices it", async () => {
    mockQuery = "tab=inventory&fromPo=po1";
    mockFromPo = {
      id: "po1",
      poNumber: "PO-1",
      supplier: { id: "s1" },
      items: [
        {
          productId: "p30",
          qtyOrdered: "60",
          unitCost: "1",
          totalCost: "60",
          packSize: 30,
          product: { name: "Acme Cola", unit: "piece", unitsPerBox: 30 },
        },
      ],
    };
    renderWithProviders(<VendorBillsPage />);
    const d = await screen.findByRole("dialog", { name: /New supplier bill/ });
    expect(await within(d).findByText("2 cases = 60 pieces", { exact: false })).toBeVisible();
    expect(within(d).queryByRole("button", { name: named("2 pieces") })).not.toBeInTheDocument();
    typeCost(d, "31");
    await tap(d, "2 pieces");
    expect(row(d).slice(0, 2)).toEqual(["1", "31"]);
  });
});

describe("qa- New supplier bill: a filled cost follows Pcs/case after the tap", () => {
  async function tapped() {
    const d = await fifteen();
    await tap(d, "15 pieces");
    return d;
  }

  it.each([
    ["30 typed back", ["", "3", "30"], "30.0000", 30],
    ["12 typed instead", ["1", "12"], "12.0000", 12],
  ])("%s: the cost sent is for that case", async (_n, keys, cost, size) => {
    const d = await tapped();
    for (const key of keys) pack(d, key);
    expect(row(d)[1]).toBe(cost);
    expect(sent(d)[0]).toMatchObject({ qty: 15, unitCost: Number(cost), packSize: size });
  });

  it("30 typed back, then the two buttons: still 30.00 a case", async () => {
    const d = await tapped();
    pack(d, "30");
    await tap(d, "15 pieces");
    await tap(d, "15 cases");
    expect(sent(d)[0]).toMatchObject({ unitCost: 30, packSize: 30 });
  });

  it("box emptied, then Use cases of 30: 30.00 a case", async () => {
    const d = await open();
    await pick(d, "Acme Tonic");
    qty(d, "15");
    await tap(d, "15 pieces");
    pack(d, "");
    await tap(d, "Use cases of 30");
    expect(sent(d)[0]).toMatchObject({ qty: 15, unitCost: 30, packSize: 30 });
  });

  it("a typed cost is not touched by a typed case size", async () => {
    const d = await fifteen("31");
    await tap(d, "15 pieces");
    pack(d, "12");
    expect(sent(d)[0]).toMatchObject({ unitCost: 31, packSize: 12 });
  });

  it("Use cases of 30 leaves no button for a double tap to hit", async () => {
    const d = await open();
    await pick(d, "Acme Tonic");
    qty(d, "150");
    pack(d, "");
    const button = await within(d).findByRole("button", { name: "Use cases of 30" });
    fireEvent.click(button);
    expect(within(d).queryByRole("button", { name: named("150 pieces") })).not.toBeInTheDocument();
    expect(row(d)[0]).toBe("30");
  });

  it("the button says which product it is for", async () => {
    await fifteen();
    expect(await screen.findByRole("button", { name: "15 pieces, Acme Cola" })).toBeInTheDocument();
  });

  it("case lines keep their words while a new product is being read", async () => {
    const d = await open();
    const add = () => {
      fireEvent.click(within(d).getByRole("button", { name: /Add Item/ }));
      return within(d).getAllByPlaceholderText(/Search product/);
    };
    const choose = async (box: HTMLElement, name: string) => {
      fireEvent.focus(box);
      fireEvent.mouseDown(await screen.findByRole("option", { name: new RegExp(name) }));
    };
    await pick(d, "Acme Cola");
    await choose(add()[1], "Acme Odd");
    await choose(add()[2], "Acme Tonic");
    const words = () => within(d).queryAllByText("Booking by the case.");
    await waitFor(() => expect(words()).toHaveLength(3));
    mockGet.mockImplementation(() => new Promise(() => {}));
    await choose(add()[3], "Acme Bag");
    expect(words()).toHaveLength(3);
  });
});

describe("qa- New supplier bill: every case size after the tap, by what is sent", () => {
  // Acme Tonic: 30 a case at 30.00 (1.00 a piece), no selling price, so the emptied box asks.
  const rows = ["none", "3", "12", "30"].flatMap((before) =>
    ["30", "12", "24", "", "use"].flatMap((after) =>
      ["filled", "typed"].map((cost) => [before, after, cost]),
    ),
  );

  it.each(rows)("before %s, after '%s', cost %s", async (before, after, cost) => {
    const d = await open();
    await pick(d, "Acme Tonic");
    qty(d, "15");
    if (cost === "typed") typeCost(d, "31");
    if (before === "none") {
      // No Pcs/case, so the only tap is the ask; it converts no cost.
      pack(d, "");
      await tap(d, "Use cases of 30");
    } else {
      pack(d, before);
      await tap(d, "15 pieces");
    }
    if (after === "use") {
      pack(d, "");
      await tap(d, "Use cases of 30");
    } else pack(d, after);

    const size = after === "use" ? 30 : Number(after) || 1;
    const unitCost = cost === "typed" ? 31 : before === "none" ? 30 : size;
    const line = sent(d)[0];
    expect([line.unitCost, line.packSize ?? 1]).toEqual([unitCost, size]);
  });

  it("12 typed before the tap, then the way back by button: 12.00 for 12", async () => {
    const d = await fifteen();
    pack(d, "12");
    await tap(d, "15 pieces");
    await tap(d, "15 cases");
    expect(sent(d)[0]).toMatchObject({ unitCost: 12, packSize: 12 });
    pack(d, "30");
    expect(sent(d)[0]).toMatchObject({ unitCost: 30, packSize: 30 });
  });

  it("the same product picked again after the tap keeps the one tap to pieces", async () => {
    const d = await fifteen();
    await tap(d, "15 pieces");
    await pick(d, "Acme Cola");
    await tap(d, "15 pieces");
    expect(sent(d)[0]).toMatchObject({ unitCost: 1, packSize: 1 });
  });

  it("case lines keep their words when a new product's read fails", async () => {
    const d = await open();
    await pick(d, "Acme Cola");
    const words = () => within(d).queryAllByText("Booking by the case.");
    await waitFor(() => expect(words()).toHaveLength(1));
    mockGet.mockImplementation(() => Promise.reject(new Error("offline")));
    fireEvent.click(within(d).getByRole("button", { name: /Add Item/ }));
    fireEvent.focus(within(d).getAllByPlaceholderText(/Search product/)[1]);
    fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Bag/ }));
    await new Promise((r) => setTimeout(r, 1500));
    expect(words()).toHaveLength(1);
  });
});

describe("qa- New supplier bill: read again after the swap work", () => {
  it.each([
    ["the way back", 30, 40],
    ["30 typed", 30, 40],
    ["12 typed", 12, 16],
  ])(
    "a scanned average that is really a case cost is never multiplied: %s",
    async (how, n, cost) => {
      const d = await open();
      mockGet.mockImplementation((url: string) =>
        Promise.resolve({
          data:
            url === "/products" ? { data: PRODUCTS } : { ...ODD, scanMatch: { levels: ["UNIT"] } },
        }),
      );
      const input = within(d).getByPlaceholderText(/Scan barcode/);
      fireEvent.change(input, { target: { value: "UNIT" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(row(d)[1]).toBe("1.3333"));
      pack(d, "30");
      expect(row(d)[1]).not.toBe("1200.0000"); // 40 x 30: the case cost multiplied
      expect(row(d)[1]).toBe("40.0000");
      await tap(d, "1 piece");
      expect(row(d)).toEqual(["1", "1.3333", "Total: $1.33"]);
      if (how === "the way back") await tap(d, "1 case");
      else pack(d, String(n));
      expect(row(d)).toEqual([String(n), `${cost}.0000`, `Total: $${cost}.00`]);
      expect(sent(d)[0]).toMatchObject({ qty: 1, unitCost: cost, packSize: n });
    },
  );

  it("the Qty label of a product sold by the box says piece after the tap, and Box again after the way back", async () => {
    const unit = COLA.unit;
    COLA.unit = "box";
    try {
      const d = await fifteen();
      const label = () => within(d).getByText(/^Qty/).textContent;
      expect(label()).toBe("Qty (Box)");
      await tap(d, "15 pieces");
      expect(label()).toBe("Qty (piece)");
      expect(sent(d)[0]).toMatchObject({ qty: 15, packSize: 1 });
      await tap(d, "15 cases");
      expect(label()).toBe("Qty (Box)");
    } finally {
      COLA.unit = unit;
    }
  });
});

describe("qa- New supplier bill: a line booked in pieces says piece over the Qty", () => {
  const units = [COLA.unit, BAG.unit];
  beforeEach(() => void ([COLA.unit, BAG.unit] = ["box", "box"]));
  afterEach(() => void ([COLA.unit, BAG.unit] = units));
  const label = (d: HTMLElement) => within(d).getByText(/^Qty/).textContent;

  it("a piece code scanned, 15 typed", async () => {
    const d = await open();
    mockGet.mockImplementation((url: string) =>
      Promise.resolve({
        data:
          url === "/products" ? { data: PRODUCTS } : { ...COLA, scanMatch: { levels: ["UNIT"] } },
      }),
    );
    const input = within(d).getByPlaceholderText(/Scan barcode/);
    fireEvent.change(input, { target: { value: "UNIT" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(row(d)[1]).toBe("1.0000"));
    qty(d, "15");
    expect(sent(d)[0]).toMatchObject({ qty: 15, unitCost: 1 });
    expect(sent(d)[0].packSize).toBeUndefined();
    await waitFor(() => expect(label(d)).toBe("Qty (piece)"));
  });

  it.each([
    ["1 typed in Pcs/case", "1", 1],
    ["Pcs/case emptied", "", undefined],
  ])("%s", async (_name, typed, packSize) => {
    const d = await fifteen();
    expect(label(d)).toBe("Qty (Box)");
    pack(d, typed);
    expect(sent(d)[0]).toMatchObject({ qty: 15, unitCost: 30 });
    expect(sent(d)[0].packSize).toBe(packSize);
    await waitFor(() => expect(label(d)).toBe("Qty (piece)"));
  });

  it("a product with no case size keeps its own unit", async () => {
    const d = await open();
    await pick(d, "Acme Bag");
    await new Promise((r) => setTimeout(r, 30));
    expect(label(d)).toBe("Qty (box)");
  });
});

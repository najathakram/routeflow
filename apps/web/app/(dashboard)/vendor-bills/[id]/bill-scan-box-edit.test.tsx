import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import VendorBillDetailPage from "./page";

/** W-3266: the same scan box on a saved draft bill in Edit, by what is sent on Save. */

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));

const COLA = { id: "p5", name: "Acme Cola", unit: "piece", averageCost: "8.25", unitsPerBox: 5 };
const bill = {
  id: "bill-1",
  billNumber: "BILL-000001",
  supplierId: "sup-1",
  supplier: { id: "sup-1", name: "Acme Supply" },
  status: "DRAFT",
  billDate: "2026-12-01",
  dueDate: "2026-12-31",
  totalOwed: 80,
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

// The line's own picker: two values for a pick, by hand or by code.
let mockScanned: { id: string; name: string; unit: string };
/** The third value: the product a late code swaps away from. */
type Pick = (id: string, product: object, from?: object) => void;
/** The callback of a lookup still running: it answers after the person has moved on. */
let mockHeld: Pick;
jest.mock("@/components/SearchableProductPicker", () => ({
  SearchableProductPicker: ({ onChange }: { onChange: Pick }) => (
    <>
      <button type="button" onClick={() => (mockHeld = onChange)}>
        field hold
      </button>
      <button type="button" onClick={() => onChange(mockScanned.id, mockScanned)}>
        field pick
      </button>
    </>
  ),
}));

const scrolled: Element[] = [];
const LINE = { id: "i1", description: "Acme Cola", productId: "p5", qty: 2, unitCost: 40 };
const CASE = { ...LINE, packSize: 5, lineTotal: 80 };
/** `levels` is what the scanned code says it is: a case code (BOX) or a piece code (UNIT). */
let levels = ["BOX"];
let barcode: () => Promise<unknown>;
let search: unknown[] = [COLA];

async function edit(...items: object[]) {
  const saved = { ...bill, items };
  mockGet.mockImplementation((url: string) => {
    if (url === "/vendor-bills/bill-1") return Promise.resolve({ data: saved });
    if (url.startsWith("/products/barcode/")) return barcode();
    if (url === "/products") return Promise.resolve({ data: { data: search } });
    return Promise.resolve({ data: [] });
  });
  mockPatch.mockResolvedValue({ data: saved });
  renderWithProviders(<VendorBillDetailPage />);
  fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
}
const hit = () => Promise.resolve({ data: { ...COLA, scanMatch: { levels } } });
beforeEach(() => {
  jest.clearAllMocks();
  levels = ["BOX"];
  barcode = hit;
  mockScanned = COLA;
  search = [COLA];
  scrolled.length = 0;
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this);
  };
});

const box = () => screen.getByPlaceholderText(/Scan barcode/);
function press(code = "CASE-1") {
  box().focus();
  fireEvent.change(box(), { target: { value: code } });
  fireEvent.keyDown(box(), { key: "Enter" });
}
/** Short waits: what an answer changes is on screen before the cursor moves, as in a browser. */
const settle = async () => {
  for (let n = 0; n < 6; n++) await act(() => new Promise<void>((r) => setTimeout(r, 20)));
};
async function scan(code?: string) {
  press(code);
  await settle();
}
async function sent() {
  fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
  await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
  return mockPatch.mock.calls[0][1].items;
}

describe("W-3266 saved draft bill in Edit: the scan box", () => {
  it("a scan adds a line without Add item, and the cursor is back in the box", async () => {
    await edit({ ...LINE, productId: null, description: "Acme freight", qty: 1 });
    await scan();
    expect(box()).toHaveValue("");
    expect(box()).toHaveFocus();
    const items = await sent();
    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({ productId: "p5", qty: 1, unitCost: 41.25, packSize: 5 });
  });

  it("a case scan adds 1 to the case line; typed cost and case size stay, the total follows", async () => {
    await edit(CASE);
    await scan();
    const items = await sent();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: "i1",
      qty: 3,
      unitCost: 40,
      packSize: 5,
      lineTotal: 120,
    });
  });

  it("a piece scan is another unit: a new line, the case line as saved", async () => {
    levels = ["UNIT"];
    await edit(CASE);
    await scan("PC-1");
    const items = await sent();
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ qty: 2, packSize: 5, lineTotal: 80 });
    expect(items[1]).toMatchObject({ productId: "p5", qty: 1, unitCost: 8.25 });
    expect(items[1].packSize).toBeUndefined();
  });

  it("a piece scan counts up a saved 'by the piece' line", async () => {
    levels = ["UNIT"];
    await edit({ ...LINE, unitCost: 8, packSize: 1, lineTotal: 16 });
    await scan("PC-1");
    const items = await sent();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ qty: 3, unitCost: 8, packSize: 1, lineTotal: 24 });
  });

  it.each([
    ["a PO lot line", { unitLabel: "5 Pieces" }, ["BOX"]],
    ["a split child", { familyGroupId: "g1" }, ["BOX"]],
    ["an order's piece line", { unitLabel: "Piece", packSize: null }, ["UNIT"]],
  ])("%s is never counted up", async (_name, extra, code) => {
    levels = code;
    await edit({ ...CASE, ...extra });
    await scan();
    const items = await sent();
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ id: "i1", qty: 2, lineTotal: 80 });
    expect(items[1]).toMatchObject({ productId: "p5", qty: 1 });
  });

  it("an unknown code offers close matches and adds nothing until one is picked", async () => {
    barcode = () => Promise.reject({ response: { status: 404 } });
    search = [{ ...COLA, sku: "COLA-1" }];
    await edit(CASE);
    await scan("COL");
    expect(screen.getByText("Did you mean Acme Cola?")).toBeInTheDocument();
    expect(screen.getAllByTitle("Remove line")).toHaveLength(1);
    expect(box()).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await settle();
    expect(await sent()).toMatchObject([{ qty: 3, lineTotal: 120 }]);
  });

  it("two scans while the first lookup still runs: the box empties at once and 2 are added", async () => {
    const held: Array<() => void> = [];
    barcode = () => new Promise((r) => held.push(() => r(hit())));
    await edit(CASE);
    press();
    expect(box()).toHaveValue("");
    press();
    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => held.forEach((f) => f()));
    await settle();
    expect(await sent()).toMatchObject([{ qty: 4, lineTotal: 160 }]);
  });

  it.each([
    ["in order", [0, 1]],
    ["the other way round", [1, 0]],
  ])("two quick scans of a new product, answered %s, make one line of 2", async (_name, order) => {
    const held: Array<() => void> = [];
    barcode = () => new Promise((r) => held.push(() => r(hit())));
    await edit({ ...LINE, productId: null, description: "Acme freight", qty: 1 });
    press();
    press();
    expect(box()).toHaveValue("");
    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => order.forEach((n) => held[n]()));
    await settle();
    const items = await sent();
    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({ productId: "p5", qty: 2 });
  });

  it("the cursor is not taken from someone typing while the lookup runs", async () => {
    const held: Array<() => void> = [];
    barcode = () => new Promise((r) => held.push(() => r(hit())));
    await edit(CASE);
    press();
    await waitFor(() => expect(held).toHaveLength(1));
    const qty = screen.getByDisplayValue("2");
    qty.focus();
    await act(async () => held.forEach((f) => f()));
    await settle();
    expect(qty).toHaveFocus();
  });

  it("Add item, then a scan: the scan fills the empty row", async () => {
    levels = ["UNIT"];
    await edit(CASE);
    fireEvent.click(screen.getByRole("button", { name: /add item/i }));
    await scan("PC-1");
    expect(screen.getAllByTitle("Remove line")).toHaveLength(2);
    expect(await sent()).toMatchObject([{ id: "i1" }, { productId: "p5", qty: 1 }]);
  });

  it("a counted-up line with no saved total still sends none", async () => {
    await edit({ ...LINE, packSize: 5 });
    await scan();
    const [item] = await sent();
    expect(item.qty).toBe(3);
    expect(item.lineTotal).toBeUndefined();
  });

  const BAG = { id: "p1", name: "Acme Bag", unit: "piece", averageCost: "2.5" };
  const inField = async (line = 0) => {
    fireEvent.click(screen.getAllByRole("button", { name: "field pick" })[line]);
    await settle();
  };

  it("A1+A2+A6: scans of two products add up, and a reopened bill sends the same", async () => {
    await edit(CASE);
    for (const p of [COLA, BAG, COLA, BAG, COLA]) {
      barcode = () => Promise.resolve({ data: p });
      await scan();
    }
    const items = await sent();
    expect(items).toMatchObject([
      { id: "i1", qty: 5, lineTotal: 200 },
      { productId: "p1", qty: 2 },
    ]);
    cleanup();
    mockPatch.mockClear();
    await edit(...items);
    expect(await sent()).toMatchObject([{ qty: 5 }, { qty: 2 }]);
  });

  it("A5: a scan into an added line's empty field fills that line", async () => {
    await edit(CASE);
    fireEvent.click(screen.getByRole("button", { name: /add item/i }));
    mockScanned = BAG;
    await inField(1);
    expect(await sent()).toMatchObject([{ qty: 2 }, { productId: "p1", qty: 1, unitCost: 2.5 }]);
  });

  it("A5: another product scanned into a locked line keeps its quantity and cost", async () => {
    await edit({ ...CASE, familyGroupId: "g1" });
    mockScanned = BAG;
    await inField();
    const items = await sent();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: "i1", productId: "p1", qty: 2, unitCost: 40 });
  });

  it.each([
    ["another product", BAG, "p1"],
    ["A5: the same product", COLA, "p5"],
  ])("PIN: %s in a line's own field keeps one line, qty as it was", async (_name, product, id) => {
    await edit(CASE);
    mockScanned = product;
    await inField();
    expect(await sent()).toMatchObject([{ id: "i1", productId: id, qty: 2, lineTotal: 80 }]);
  });

  const two = [CASE, { id: "i2", description: "Acme Bag", productId: "p1", qty: 1, unitCost: 3 }];
  const hold = (line: number) =>
    fireEvent.click(screen.getAllByRole("button", { name: "field hold" })[line]);
  const drop = (line: number) =>
    fireEvent.click(screen.getAllByRole("button", { name: /remove line/i })[line]);
  const answerLate = async (from?: object, p: { id: string; name: string } = BAG) => {
    act(() => mockHeld(p.id, p, from));
    await settle();
  };

  it("a late scan lands on the line it was made in, also after a line above was removed", async () => {
    await edit(...two);
    hold(1);
    drop(0);
    await answerLate(undefined, COLA);
    expect(await sent()).toMatchObject([{ id: "i2", productId: "p5", qty: 1 }]);
  });

  it("a late scan for a removed line does nothing", async () => {
    await edit(...two);
    hold(1);
    drop(1);
    await answerLate();
    const items = await sent();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: "i1", qty: 2 });
  });

  it("a late scan does not take the cursor from someone typing in another line", async () => {
    await edit(...two);
    hold(1);
    const qty = screen.getAllByRole("spinbutton")[0];
    qty.focus();
    await answerLate();
    expect(qty).toHaveFocus();
    expect(await sent()).toMatchObject([{ qty: 2 }, { qty: 1 }]);
  });

  it("two late answers in one render both land", async () => {
    await edit(...two);
    hold(0);
    const first = mockHeld;
    hold(1);
    act(() => {
      first("p1", BAG);
      mockHeld("p5", COLA);
    });
    await settle();
    expect(await sent()).toMatchObject([
      { id: "i1", productId: "p1", qty: 2 },
      { id: "i2", productId: "p5", qty: 1 },
    ]);
  });

  it("a quantity typed in the same render as a late answer stays", async () => {
    await edit(CASE);
    hold(0);
    act(() => {
      fireEvent.change(screen.getAllByRole("spinbutton")[0], { target: { value: "7" } });
      mockHeld("p5", COLA);
    });
    await settle();
    expect(await sent()).toMatchObject([{ qty: 7 }]);
  });

  /** Enter picked `COLA` by its name at once; the lookup then answers with `BAG`. */
  async function swap(typedCost?: string) {
    fireEvent.click(screen.getByRole("button", { name: /add item/i }));
    await inField(1);
    if (typedCost) {
      const cost = screen.getAllByRole("spinbutton").at(-1) as HTMLElement;
      fireEvent.change(cost, { target: { value: typedCost } });
    }
    hold(1);
    await answerLate(COLA);
  }

  it.each([
    ["the second product's cost", undefined, 2.5],
    ["a cost typed in between", "40", 40],
  ])("a swap leaves the second product, qty 1, with %s", async (_name, typed, unitCost) => {
    await edit({ ...LINE, productId: null, description: "Acme freight", qty: 1 });
    await swap(typed);
    const line = (await sent())[1];
    expect(line).toMatchObject({ productId: "p1", description: "Acme Bag", qty: 1, unitCost });
    expect(line.packSize).toBeUndefined();
  });

  const costBox = () => screen.getAllByRole("spinbutton").at(-1) as HTMLElement;
  const freight = { ...LINE, productId: null, description: "Acme freight", qty: 1 };
  /** Add item, pick `first` by name, type, then the lookup swaps in `second`. */
  async function pickThenSwap(first: typeof BAG, second: typeof BAG, type: () => void) {
    await edit(freight);
    fireEvent.click(screen.getByRole("button", { name: /add item/i }));
    mockScanned = first;
    await inField(1);
    type();
    hold(1);
    await answerLate(first, second);
    return (await sent())[1];
  }

  it("a swap keeps a typed quantity", async () => {
    const line = await pickThenSwap(COLA as never, BAG, () =>
      fireEvent.change(screen.getAllByRole("spinbutton").at(-3) as HTMLElement, {
        target: { value: "7" },
      }),
    );
    expect(line).toMatchObject({ productId: "p1", qty: 7 });
  });

  it("a swap takes pieces per case from the second product, also over a typed cost", async () => {
    const line = await pickThenSwap(BAG, COLA as never, () =>
      fireEvent.change(costBox(), { target: { value: "40" } }),
    );
    expect(line).toMatchObject({ productId: "p5", packSize: 5, unitCost: 40 });
  });

  it("a swap on a saved line keeps the saved cost and case size, as any re-pick does", async () => {
    await edit(CASE);
    await inField();
    hold(0);
    await answerLate(COLA);
    const [line] = await sent();
    expect(line).toMatchObject({ id: "i1", productId: "p1", qty: 2, unitCost: 40, packSize: 5 });
  });

  it("a quantity and a cost typed in the same render as a plain pick stay", async () => {
    await edit(CASE);
    fireEvent.click(screen.getByRole("button", { name: /add item/i }));
    hold(1);
    act(() => {
      fireEvent.change(screen.getAllByRole("spinbutton").at(-3)!, { target: { value: "7" } });
      fireEvent.change(costBox(), { target: { value: "39" } });
      mockHeld("p1", BAG);
    });
    await settle();
    expect((await sent())[1]).toMatchObject({ productId: "p1", qty: 7, unitCost: 39 });
  });

  it("a product picked by hand in the same render as the swap stays", async () => {
    await edit(CASE);
    hold(0);
    mockScanned = { id: "p9", name: "Acme Tea", unit: "piece" };
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "field pick" }));
      mockHeld("p1", BAG, COLA);
    });
    await settle();
    expect(await sent()).toMatchObject([{ productId: "p9", qty: 2 }]);
  });

  it("a swap to a product on another line neither merges nor adds up", async () => {
    await edit({ ...LINE, id: "i2", productId: "p1", description: "Acme Bag", unitCost: 3 });
    await swap();
    expect(await sent()).toMatchObject([
      { productId: "p1", qty: 2 },
      { productId: "p1", qty: 1 },
    ]);
  });

  it("on a long bill the new line comes into view", async () => {
    await edit({ ...LINE, productId: null, description: "Acme freight" });
    await scan();
    expect(
      scrolled.some(
        (el) => el.querySelector("#vb-edit-pack-1") && !el.querySelector("#vb-edit-pack-0"),
      ),
    ).toBe(true);
  });

  it("a saved line with no product keeps its id, quantity and cost when a product is scanned into it", async () => {
    await edit({ ...CASE, productId: null, description: "cola 5pk", qty: 10, lineTotal: 400 });
    await inField();
    expect(await sent()).toMatchObject([
      { id: "i1", productId: "p5", qty: 10, unitCost: 40, packSize: 5, lineTotal: 400 },
    ]);
  });

  it("a quantity typed on an added line stays when its product is scanned there", async () => {
    await edit(freight);
    fireEvent.click(screen.getByRole("button", { name: /add item/i }));
    fireEvent.change(screen.getAllByRole("spinbutton").at(-3) as HTMLElement, {
      target: { value: "12" },
    });
    await inField(1);
    expect((await sent())[1]).toMatchObject({ productId: "p5", qty: 12, packSize: 5 });
  });

  it("a piece code scanned into an added line makes it a piece line", async () => {
    await edit(freight);
    fireEvent.click(screen.getByRole("button", { name: /add item/i }));
    mockScanned = { ...COLA, scanMatch: { levels: ["UNIT"] } } as never;
    await inField(1);
    const line = (await sent())[1];
    expect(line).toMatchObject({ productId: "p5", qty: 1, unitCost: 8.25 });
    expect(line.packSize).toBeUndefined();
  });

  it("a lookup that answers after Cancel adds nothing to the next edit", async () => {
    let release!: () => void;
    barcode = () => new Promise((r) => (release = () => r(hit())));
    await edit(CASE);
    press();
    fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
    await act(async () => release());
    await settle();
    expect(await sent()).toMatchObject([{ id: "i1", qty: 2 }]);
  });

  it("PIN: a case size changed on the product since: a line of its own, the saved one as it was", async () => {
    await edit({ ...CASE, packSize: 6 });
    await scan();
    expect(await sent()).toMatchObject([
      { id: "i1", qty: 2, packSize: 6, lineTotal: 80 },
      { productId: "p5", qty: 1, packSize: 5, unitCost: 41.25 },
    ]);
  });

  it("PIN: a saved cost and a typed one both stay when the line counts up", async () => {
    await edit(CASE);
    fireEvent.change(costBox(), { target: { value: "39" } });
    await scan();
    expect(await sent()).toMatchObject([{ id: "i1", qty: 3, unitCost: 39, lineTotal: 117 }]);
  });

  it.each(["RECEIVED", "PAID", "VOID"])("PIN: a %s bill shows no scan box", async (status) => {
    const saved = { ...bill, status, receivedDate: "2026-12-02", items: [CASE] };
    mockGet.mockImplementation((url: string) =>
      Promise.resolve({ data: url === "/vendor-bills/bill-1" ? saved : [] }),
    );
    renderWithProviders(<VendorBillDetailPage />);
    await screen.findAllByText("BILL-000001");
    expect(screen.queryByPlaceholderText(/Scan barcode/)).toBeNull();
  });

  describe("another product scanned into a line that scans counted up", () => {
    const into = async (p: typeof mockScanned, times = 1) => {
      mockScanned = p;
      for (let n = 0; n < times; n++) await inField();
    };

    it("saved 2 at 80.00, A 4 times, then B: 2 and 80.00, same id", async () => {
      await edit(CASE);
      await into(COLA, 4);
      await into(BAG);
      expect(await sent()).toMatchObject([
        { id: "i1", productId: "p1", qty: 2, unitCost: 40, lineTotal: 80 },
      ]);
    });

    it.each([null, "p5"])("PIN: a saved 24 (product %s), then B: 24", async (productId) => {
      await edit({ ...CASE, productId, qty: 24, lineTotal: 960 });
      await into(BAG);
      expect(await sent()).toMatchObject([{ id: "i1", productId: "p1", qty: 24, lineTotal: 960 }]);
    });

    it("PIN: A 4 times, 7 typed, then B: 7", async () => {
      await edit(CASE);
      await into(COLA, 4);
      fireEvent.change(screen.getByDisplayValue("2"), { target: { value: "7" } });
      await into(BAG);
      expect(await sent()).toMatchObject([{ id: "i1", productId: "p1", qty: 7 }]);
    });
  });

  describe("Save pressed while a scanned code is looked up", () => {
    let release: () => void;
    const click = (name: RegExp) => fireEvent.click(screen.getByRole("button", { name }));
    const answerNow = async () => {
      await act(async () => release());
      await settle();
    };
    beforeEach(() => {
      barcode = () => new Promise((r) => (release = () => r(hit())));
    });

    it("waits, then sends the scan in one save", async () => {
      await edit(CASE);
      press();
      click(/save changes/i);
      await settle();
      expect(mockPatch).not.toHaveBeenCalled();
      await answerNow();
      expect(mockPatch).toHaveBeenCalledTimes(1);
      expect(mockPatch.mock.calls[0][1].items).toMatchObject([
        { id: "i1", qty: 3, lineTotal: 120 },
      ]);
    });

    it("Cancel meanwhile sends nothing later", async () => {
      await edit(CASE);
      press();
      click(/save changes/i);
      click(/^cancel$/i);
      await answerNow();
      expect(mockPatch).not.toHaveBeenCalled();
    });

    it("Save anyway waits too, and still says so", async () => {
      await edit(CASE);
      const duplicate = { billId: "b9", billNumber: "BILL-9", totalOwed: 1, resumable: false };
      mockPatch.mockRejectedValueOnce({
        response: { status: 409, data: { code: "DUPLICATE_VENDOR_BILL", duplicate } },
      });
      click(/save changes/i);
      await screen.findByRole("button", { name: "Save anyway" });
      press();
      click(/save anyway/i);
      await answerNow();
      expect(mockPatch).toHaveBeenCalledTimes(2);
      expect(mockPatch.mock.calls[1][1]).toMatchObject({
        allowDuplicate: true,
        items: [{ id: "i1", qty: 3, lineTotal: 120 }],
      });
    });

    it.each([
      ["leaving the page sends every edit, once", false, 1],
      ["PIN: Cancel, then leaving the page, sends nothing", true, 0],
    ])("%s", async (_name, cancel, count) => {
      await edit(CASE);
      fireEvent.change(screen.getByDisplayValue("2"), { target: { value: "9" } });
      press();
      click(/save changes/i);
      if (cancel) click(/^cancel$/i);
      cleanup();
      await answerNow();
      expect(mockPatch).toHaveBeenCalledTimes(count);
      if (count) expect(mockPatch.mock.calls[0][1].items).toMatchObject([{ id: "i1", qty: 9 }]);
    });

    it("a product with no cost is left off that save and named", async () => {
      await edit(CASE);
      const product = { id: "p7", name: "Acme New", unit: "piece" };
      barcode = () => new Promise((r) => (release = () => r({ data: product })));
      press("NEW-7");
      click(/save changes/i);
      await answerNow();
      expect(mockPatch).toHaveBeenCalledTimes(1);
      expect(mockPatch.mock.calls[0][1].items).toHaveLength(1);
      expect(mockPatch.mock.calls[0][1].items[0]).toMatchObject({ id: "i1", qty: 2 });
      expect(screen.getAllByText("Not on this bill, no cost: Acme New")[0]).toBeInTheDocument();
    });
  });
});

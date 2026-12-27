import * as React from "react";
import {
  act,
  cleanup,
  screen,
  within,
  fireEvent,
  waitFor,
  renderWithProviders,
} from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import ExpensesPage from "./page";

/** W-3266: one scan box above the lines on New supplier bill. "PIN" tests pass before the change. */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams("tab=inventory"),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (...a: unknown[]) => mockGet(...a), post: jest.fn() },
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
// The line's own Product field: the real scanner button, and a shortcut that reports a code as its camera does.
jest.mock("@/components/BarcodeScannerButton", () => {
  const real = jest.requireActual("@/components/BarcodeScannerButton");
  return {
    BarcodeScannerButton: (p: { onScan: (code: string, source: "field") => void }) => (
      <>
        <real.BarcodeScannerButton {...p} />
        <button type="button" onClick={() => p.onScan("CASE-1", "field")}>
          scan into product field
        </button>
      </>
    ),
  };
});

const COLA = { id: "p5", name: "Acme Cola", unit: "piece", averageCost: "8.25", unitsPerBox: 5 };
const BAG = { id: "p1", name: "Acme Bag", unit: "piece", averageCost: "2.5", unitsPerBox: 1 };
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [COLA, BAG] } }),
}));

const LIME = { id: "p3", name: "Acme Lime", unit: "piece", averageCost: "5", unitsPerBox: 1 };
const COLA_PIECE = { ...COLA, scanMatch: { levels: ["UNIT"] } };
const ICE = { id: "p9", name: "Acme Ice", unit: "piece", averageCost: "12", unitsPerBox: 1 };
const NO_COST = { id: "p7", name: "Acme New", unit: "piece" };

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
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useSuppliers: () => ({ data: [{ id: "s1", name: "Acme Supply" }] }),
  usePurchaseOrders: () => ({ data: { data: [] } }),
  usePurchaseOrder: () => ({ data: undefined }),
}));

const scrolled: Element[] = [];
beforeEach(() => {
  jest.clearAllMocks();
  scrolled.length = 0;
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this);
  };
  answer(COLA);
});
const answer = (p: object) => mockGet.mockResolvedValue({ data: p });

async function openDialog() {
  renderWithProviders(<ExpensesPage />);
  fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
  const dialog = await screen.findByRole("dialog", { name: /New supplier bill/ });
  const [supplier] = within(dialog).getAllByRole("combobox");
  fireEvent.change(supplier, { target: { value: "s1" } });
  const [, due] = Array.from(dialog.querySelectorAll('input[type="date"]'));
  fireEvent.change(due, { target: { value: "2026-12-30" } });
  return dialog;
}
const box = (d: HTMLElement) => within(d).getByPlaceholderText(/Scan barcode/);
function press(d: HTMLElement, code = "CASE-1") {
  box(d).focus();
  fireEvent.change(box(d), { target: { value: code } });
  fireEvent.keyDown(box(d), { key: "Enter" });
}
async function scan(d: HTMLElement) {
  press(d);
  await waitFor(() => expect(box(d)).toHaveValue(""));
  await settle(); // the box empties before the lookup answers
}
async function pick(d: HTMLElement, name: string) {
  fireEvent.focus(within(d).getByPlaceholderText(/Search product/));
  fireEvent.mouseDown(await screen.findByRole("option", { name: new RegExp(name) }));
}
const sent = (d: HTMLElement) => {
  fireEvent.click(within(d).getByRole("button", { name: "Create bill" }));
  return mockCreateBill.mock.calls[0][0].items;
};
/** Short waits: what an answer changes is on screen before the cursor moves, as in a browser. */
const settle = async () => {
  for (let n = 0; n < 6; n++) await act(() => new Promise<void>((r) => setTimeout(r, 20)));
};
/** Lookups that answer only when released. */
function hold() {
  const held: Array<() => void> = [];
  mockGet.mockImplementation(() => new Promise((r) => held.push(() => r({ data: COLA }))));
  return { held, release: () => act(async () => held.forEach((f) => f())) };
}

describe("W-3266 New supplier bill: the scan box", () => {
  it("the box is empty at once, so a second scan cannot join the first code", async () => {
    const d = await openDialog();
    const lookups = hold();
    press(d);
    expect(box(d)).toHaveValue("");
    await lookups.release();
  });

  it("two scans while the first lookup still runs send one line of 2", async () => {
    const d = await openDialog();
    const lookups = hold();
    press(d);
    press(d);
    await waitFor(() => expect(lookups.held).toHaveLength(2));
    await lookups.release();
    await settle();
    expect(sent(d)).toMatchObject([{ productId: "p5", qty: 2, packSize: 5 }]);
  });

  it.each([
    ["in order", [0, 1]],
    ["the other way round", [1, 0]],
  ])("two quick scans of a new product, answered %s, make one line of 2", async (_name, order) => {
    const d = await openDialog();
    const lookups = hold();
    press(d);
    press(d);
    expect(box(d)).toHaveValue("");
    await waitFor(() => expect(lookups.held).toHaveLength(2));
    await act(async () => order.forEach((n) => lookups.held[n]()));
    await settle();
    expect(sent(d)).toMatchObject([{ productId: "p5", qty: 2 }]);
  });

  it("on a long bill the new line comes into view", async () => {
    const d = await openDialog();
    await pick(d, "Acme Bag");
    scrolled.length = 0;
    await scan(d);
    await waitFor(() =>
      expect(
        scrolled.some((el) => el.querySelector("#vb-pack-1") && !el.querySelector("#vb-pack-0")),
      ).toBe(true),
    );
  });

  it("Add Item, then a scan: the scan fills the empty row", async () => {
    const d = await openDialog();
    await pick(d, "Acme Bag");
    fireEvent.click(within(d).getByRole("button", { name: /Add Item/ }));
    await scan(d);
    expect(within(d).getAllByLabelText("Pcs/case")).toHaveLength(2);
    expect(sent(d)).toMatchObject([{ productId: "p1" }, { productId: "p5", qty: 1 }]);
  });

  it("a failed lookup says which code, so it is not lost with the cleared box", async () => {
    const d = await openDialog();
    mockGet.mockRejectedValue({ response: { status: 500 } });
    await scan(d);
    expect(screen.getAllByText(/CASE-1/)[0]).toBeInTheDocument();
  });

  it("PIN: an unknown code in a line's Product field keeps the cursor there for the choice", async () => {
    const d = await openDialog();
    mockGet.mockImplementation((url: string) =>
      url.startsWith("/products/barcode/")
        ? Promise.reject({ response: { status: 404 } })
        : Promise.resolve({ data: { data: [] } }),
    );
    const field = within(d).getByPlaceholderText(/Search product/);
    field.focus();
    fireEvent.click(within(d).getByRole("button", { name: "scan into product field" }));
    await settle();
    expect(field).toHaveFocus();
  });

  const field = (d: HTMLElement, line = 0) =>
    within(d).getAllByPlaceholderText(/Search product/)[line];
  async function scanIntoField(d: HTMLElement, p: object, line = 0) {
    answer(p);
    field(d, line).focus();
    fireEvent.click(within(d).getAllByRole("button", { name: "scan into product field" })[line]);
    await settle();
  }

  it("A1: five scans, one by one and then on top of each other, make one line of 10", async () => {
    const d = await openDialog();
    for (let n = 0; n < 5; n++) await scan(d);
    const lookups = hold();
    for (let n = 0; n < 5; n++) press(d);
    await waitFor(() => expect(lookups.held).toHaveLength(5));
    await lookups.release();
    await settle();
    expect(sent(d)).toMatchObject([{ productId: "p5", qty: 10 }]);
  });

  it("A2: A, B, A, B, A sends A 3 and B 2", async () => {
    const d = await openDialog();
    for (const p of [COLA, BAG, COLA, BAG, COLA]) {
      answer(p);
      await scan(d);
    }
    expect(sent(d)).toMatchObject([
      { productId: "p5", qty: 3 },
      { productId: "p1", qty: 2 },
    ]);
  });

  it("A5: the same product scanned in its line's own field changes nothing", async () => {
    const d = await openDialog();
    await pick(d, "Acme Bag");
    fireEvent.click(within(d).getByRole("button", { name: /Add Item/ }));
    await scanIntoField(d, COLA, 1);
    await scanIntoField(d, COLA, 1);
    expect(field(d, 1)).toHaveValue("Acme Cola");
    expect(sent(d)).toMatchObject([
      { productId: "p1", qty: 1 },
      { productId: "p5", qty: 1 },
    ]);
  });

  it("A3+A5: its own piece code in a case line's field changes nothing", async () => {
    const d = await openDialog();
    await scan(d);
    await scanIntoField(d, { ...COLA, scanMatch: { levels: ["UNIT"] } });
    expect(sent(d)).toMatchObject([{ qty: 1, packSize: 5, unitCost: 41.25 }]);
  });

  it("PIN: another product in a filled line's own field replaces it, as on New invoice", async () => {
    const d = await openDialog();
    await scan(d);
    await scanIntoField(d, BAG);
    expect(sent(d)).toMatchObject([{ productId: "p1", qty: 1 }]);
  });

  it("A5: Enter after a short code in a line's field does not create the bill", async () => {
    const d = await openDialog();
    fireEvent.change(field(d), { target: { value: "ab1" } });
    expect(fireEvent.keyDown(field(d), { key: "Enter" })).toBe(false);
  });

  /** A Bag line then a Cola line, and lookups from their fields that answer when the test says. */
  async function twoLinesHeld() {
    const d = await openDialog();
    await pick(d, "Acme Bag");
    fireEvent.click(within(d).getByRole("button", { name: /Add Item/ }));
    await scanIntoField(d, COLA, 1);
    const held: Array<(p: object) => void> = [];
    mockGet.mockImplementation(() => new Promise((r) => held.push((p) => r({ data: p }))));
    const fromField = async (line: number) => {
      fireEvent.click(within(d).getAllByRole("button", { name: "scan into product field" })[line]);
      await waitFor(() => expect(held.length).toBeGreaterThan(0));
    };
    return { d, held, fromField };
  }

  it("late answer: an earlier line removed meanwhile, it still lands on its own line", async () => {
    const { d, held, fromField } = await twoLinesHeld();
    await fromField(1);
    fireEvent.click(d.querySelector("[data-bill-line] button.h-9") as HTMLElement);
    await act(async () => held[0](BAG));
    await settle();
    expect(sent(d)).toMatchObject([{ productId: "p1", qty: 1 }]);
  });

  it("late answers: two in one render both land", async () => {
    const { d, held, fromField } = await twoLinesHeld();
    await fromField(0);
    await fromField(1);
    await act(async () => {
      held[0](COLA);
      held[1](BAG);
    });
    await settle();
    expect(sent(d)).toMatchObject([
      { productId: "p5", qty: 1 },
      { productId: "p1", qty: 1 },
    ]);
  });

  it("late answer: a quantity typed in the same render stays", async () => {
    const { d, held, fromField } = await twoLinesHeld();
    await fromField(1);
    await act(async () => {
      fireEvent.change(within(d).getAllByLabelText(/^Qty/)[1], { target: { value: "7" } });
      held[0](COLA);
    });
    await settle();
    expect(sent(d)).toMatchObject([{ qty: 1 }, { qty: 7 }]);
  });

  it("PIN: counting up keeps a typed cost and case size, and the cursor stays in the box", async () => {
    const d = await openDialog();
    await scan(d);
    fireEvent.change(within(d).getByLabelText("Case Cost ($)"), { target: { value: "40" } });
    fireEvent.change(within(d).getByLabelText("Pcs/case"), { target: { value: "5" } });
    await scan(d);
    await waitFor(() => expect(box(d)).toHaveFocus());
    expect(sent(d)).toMatchObject([{ qty: 2, unitCost: 40, packSize: 5 }]);
  });

  it("PIN: the cursor is not taken from someone typing while the lookup runs", async () => {
    const d = await openDialog();
    const lookups = hold();
    press(d);
    const notes = within(d).getByPlaceholderText(/Internal notes/);
    notes.focus();
    await lookups.release();
    await settle();
    expect(notes).toHaveFocus();
  });

  it("PIN: an archived product adds no line", async () => {
    const d = await openDialog();
    answer({ ...COLA, isActive: false });
    await scan(d);
    expect(screen.getAllByText(/is archived/)[0]).toBeInTheDocument();
    expect(within(d).getByPlaceholderText(/Search product/)).toHaveValue("");
    expect(within(d).getByRole("button", { name: /Add Item/ })).toBeEnabled();
  });

  it("a quantity typed before the product is scanned into its line stays", async () => {
    const d = await openDialog();
    fireEvent.change(within(d).getByLabelText(/^Qty/), { target: { value: "12" } });
    await scanIntoField(d, COLA);
    expect(sent(d)).toMatchObject([{ productId: "p5", qty: 12, packSize: 5, unitCost: 41.25 }]);
  });

  it("a cost typed before the product is scanned into its line stays", async () => {
    const d = await openDialog();
    fireEvent.change(within(d).getByLabelText(/Cost/), { target: { value: "7" } });
    await scanIntoField(d, COLA);
    expect(sent(d)).toMatchObject([{ productId: "p5", qty: 1, unitCost: 7 }]);
  });

  it("a piece code of another product scanned into a filled line makes it a piece line", async () => {
    const d = await openDialog();
    await pick(d, "Acme Bag");
    await scanIntoField(d, { ...COLA, scanMatch: { levels: ["UNIT"] } });
    const [line] = sent(d);
    expect(line).toMatchObject({ productId: "p5", qty: 1, unitCost: 8.25 });
    expect(line.packSize).toBeUndefined();
  });

  it("a lookup that answers after the window was closed adds nothing to the next bill", async () => {
    let d = await openDialog();
    const lookups = hold();
    press(d);
    fireEvent.click(within(d).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getAllByRole("button", { name: "New bill" })[0]);
    d = await screen.findByRole("dialog", { name: /New supplier bill/ });
    await lookups.release();
    await settle();
    expect(field(d)).toHaveValue("");
  });

  it("codes that added nothing stay on screen until they are added or cleared", async () => {
    const d = await openDialog();
    mockGet.mockRejectedValue({ response: { status: 500 } });
    press(d, "CODE-A");
    press(d, "CODE-B");
    await settle();
    expect(within(d).getByText("Not added: CODE-A, CODE-B")).toBeInTheDocument();
    answer(COLA);
    press(d, "CODE-A");
    await settle();
    expect(within(d).getByText("Not added: CODE-B")).toBeInTheDocument();
    fireEvent.click(within(d).getByRole("button", { name: "Clear codes not added" }));
    expect(within(d).queryByText(/Not added/)).toBeNull();
    expect(box(d)).toHaveFocus();
  });

  it("a lookup has a time limit, so a code never waits without an answer", async () => {
    const d = await openDialog();
    await scan(d);
    expect(mockGet).toHaveBeenCalledWith("/products/barcode/CASE-1", { timeout: 6000 });
  });

  it("a screen reader hears what the box is", async () => {
    const d = await openDialog();
    expect(within(d).getByRole("textbox", { name: "Scan item:" })).toBe(box(d));
  });

  it("a scan that fills the empty line leaves the cursor someone has there", async () => {
    const d = await openDialog();
    const lookups = hold();
    press(d);
    const qty = within(d).getByLabelText(/^Qty/);
    qty.focus();
    await lookups.release();
    await settle();
    expect(field(d)).toHaveValue("Acme Cola");
    expect(qty).toHaveFocus();
  });

  it("two products scanned into one line's own field: the last one has it, as before the scan box", async () => {
    const d = await openDialog();
    const held: Array<(p: object) => void> = [];
    mockGet.mockImplementation(() => new Promise((r) => held.push((p) => r({ data: p }))));
    const intoField = within(d).getByRole("button", { name: "scan into product field" });
    fireEvent.click(intoField);
    fireEvent.click(intoField);
    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => held[0](COLA));
    await act(async () => held[1](BAG));
    await settle();
    expect(sent(d)).toMatchObject([{ productId: "p1", qty: 1 }]);
  });

  describe("another product scanned into a line that scans counted up", () => {
    const type = (d: HTMLElement, qty: string) =>
      fireEvent.change(within(d).getByLabelText(/^Qty/), { target: { value: qty } });
    const intoField = async (d: HTMLElement, p: object, times = 1) => {
      for (let n = 0; n < times; n++) await scanIntoField(d, p);
    };
    const inBox = async (d: HTMLElement, times: number) => {
      for (let n = 0; n < times; n++) await scan(d);
    };

    it("4 scans of A, then B in the line's own field: 1 of B", async () => {
      const d = await openDialog();
      await intoField(d, COLA, 4);
      await intoField(d, BAG);
      expect(sent(d)).toMatchObject([{ productId: "p1", qty: 1 }]);
    });

    it("12 typed, A twice, then B: 12 of B", async () => {
      const d = await openDialog();
      type(d, "12");
      await intoField(d, COLA, 2);
      await intoField(d, BAG);
      expect(sent(d)).toMatchObject([{ productId: "p1", qty: 12 }]);
    });

    it("4 scans of A in the box, then B in the line's field: 4 of B, as before the scan box", async () => {
      const d = await openDialog();
      await inBox(d, 4);
      await intoField(d, BAG);
      expect(sent(d)).toMatchObject([{ productId: "p1", qty: 4 }]);
    });

    it("PIN: 4 scans of A, 7 typed, then B: 7 of B", async () => {
      const d = await openDialog();
      await intoField(d, COLA, 4);
      type(d, "7");
      await intoField(d, BAG);
      expect(sent(d)).toMatchObject([{ productId: "p1", qty: 7 }]);
    });

    it("PIN: 4 scans of A, B picked by hand, then A scanned there: 4 each time", async () => {
      const d = await openDialog();
      await inBox(d, 4);
      await pick(d, "Acme Bag");
      expect(within(d).getByLabelText(/^Qty/)).toHaveValue(4);
      await intoField(d, COLA);
      expect(sent(d)).toMatchObject([{ productId: "p5", qty: 4 }]);
    });
  });

  describe("Create pressed while a scanned code is looked up", () => {
    const click = (d: HTMLElement, name: string) =>
      fireEvent.click(within(d).getByRole("button", { name }));
    /** 1 of A on the bill, a second scan of it still running. */
    async function scanning() {
      const d = await openDialog();
      await scan(d);
      const lookups = hold();
      press(d);
      return { d, lookups };
    }
    const bills = () => mockCreateBill.mock.calls.map(([bill]) => bill);

    it("waits, then sends the scan on one bill", async () => {
      const { d, lookups } = await scanning();
      click(d, "Create bill");
      await settle();
      expect(bills()).toHaveLength(0);
      await lookups.release();
      await settle();
      expect(bills()).toMatchObject([{ items: [{ productId: "p5", qty: 2 }] }]);
    });

    it("Cancel meanwhile sends nothing later", async () => {
      const { d, lookups } = await scanning();
      click(d, "Create bill");
      click(d, "Cancel");
      await lookups.release();
      await settle();
      expect(bills()).toHaveLength(0);
    });

    it("Create anyway waits too, and still says so", async () => {
      const d = await openDialog();
      await scan(d);
      click(d, "Create bill");
      const duplicate = { billId: "b9", billNumber: "BILL-9", totalOwed: 1, resumable: false };
      const refused = { response: { data: { code: "DUPLICATE_VENDOR_BILL", duplicate } } };
      act(() => mockCreateBill.mock.calls[0][1].onError(refused));
      const lookups = hold();
      press(d);
      click(d, "Create anyway");
      await lookups.release();
      await settle();
      expect(bills()).toHaveLength(2);
      expect(bills()[1]).toMatchObject({ allowDuplicate: true, items: [{ qty: 2 }] });
    });

    it.each([
      ["fails", () => Promise.reject({ response: { status: 500 } })],
      ["never answers", () => new Promise(() => {})],
    ])("a lookup that %s: the bill still saves and the code is named", async (_name, lookup) => {
      const d = await openDialog();
      await scan(d);
      mockGet.mockImplementation(lookup);
      jest.useFakeTimers();
      try {
        press(d, "LOST-9");
        click(d, "Create bill");
        await act(() => jest.advanceTimersByTimeAsync(12_000));
      } finally {
        jest.useRealTimers();
      }
      expect(bills()).toMatchObject([{ items: [{ productId: "p5", qty: 1 }] }]);
      expect(within(d).getByText("Not added: LOST-9")).toBeInTheDocument();
    });
  });

  describe("codes looked up as the API does, at its own pace", () => {
    const CODES: Record<string, object> = {
      "AC-100": COLA,
      "AC-200": BAG,
      "AC-300": NO_COST,
      "AC-101": COLA_PIECE,
      "AC-400": ICE,
    };
    const later = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const wait = (ms: number) => act(async () => void (await later(ms)));
    const answerIn = (ms: number) =>
      mockGet.mockImplementation(async (url: string, opts?: object) => {
        await later(ms);
        const product = CODES[url.split("/").pop()!];
        const status = url.endsWith("AC-500") ? 500 : 404; // AC-500: the lookup itself fails
        if (url.startsWith("/products/barcode/") && !product) throw { response: { status } };
        const near = JSON.stringify(opts ?? {}).includes("AC-LIM") ? [LIME] : [];
        return { data: product ?? { data: near } };
      });
    /** A scanner: its keys go to whatever has the cursor. */
    function wedge(code: string) {
      const at = document.activeElement as HTMLInputElement;
      for (const key of code) {
        fireEvent.keyDown(at, { key });
        fireEvent.change(at, { target: { value: at.value + key } });
      }
      fireEvent.keyDown(at, { key: "Enter" });
    }
    const type = (d: HTMLElement, label: RegExp, value: string) =>
      fireEvent.change(within(d).getByLabelText(label), { target: { value } });
    const create = (d: HTMLElement) =>
      fireEvent.click(within(d).getByRole("button", { name: "Create bill" }));
    const inBox = async (d: HTMLElement, code: string) => {
      press(d, code);
      await settle();
    };
    const bills = () => mockCreateBill.mock.calls.map(([bill]) => bill.items);
    beforeEach(() => answerIn(0));

    it.each([
      ["quantity 12", /^Qty/, "12", 12],
      ["a cleared quantity", /^Qty/, "", 1],
      ["a cost", /Cost/, "7", 1],
      ["a case size", /^Pcs\/case/, "10", 1],
    ])("%s typed on the empty first line, then a scan: it fills that line", async (...row) => {
      const [, label, value, qty] = row;
      const d = await openDialog();
      type(d, label, value);
      await inBox(d, "AC-100");
      create(d);
      expect(bills()).toMatchObject([[{ productId: "p5", qty, unitCost: 41.25, packSize: 5 }]]);
    });

    it.each([
      ["0", 3],
      ["", 2],
    ])("quantity '%s', counted up in the box, then B in its field: %i of B", async (typed, qty) => {
      const d = await openDialog();
      await inBox(d, "AC-100");
      type(d, /^Qty/, typed);
      for (let n = typed ? 3 : 1; n > 0; n--) await inBox(d, "AC-100");
      await scanIntoField(d, BAG);
      create(d);
      expect(bills()).toMatchObject([[{ productId: "p1", qty }]]);
    });

    it.each([
      [
        "A 4 times: 1 of A",
        ["AC-100", "AC-100", "AC-100", "AC-100"],
        [{ productId: "p5", qty: 1 }],
      ],
      [
        "A, A, B, B: 1 of B",
        ["AC-100", "AC-100", "AC-200", "AC-200"],
        [{ productId: "p1", qty: 1 }],
      ],
    ])(
      "PIN: click the line's field, scan %s, each looked up for a second",
      async (_name, codes, items) => {
        const d = await openDialog();
        answerIn(1000);
        act(() => field(d).focus());
        for (const code of codes) {
          wedge(code);
          await wait(300);
        }
        await wait(1200);
        create(d);
        expect(bills()).toMatchObject([items]);
      },
      15_000,
    );

    it.each([
      ["another product", "AC-200", "p1"],
      ["the same product", "AC-100", "p5"],
    ])(
      "PIN: a slow code in the empty line's field, then %s faster in the box: both are there",
      async (_name, code, second) => {
        const d = await openDialog();
        answerIn(300);
        act(() => field(d).focus());
        wedge("AC-100");
        await wait(50); // its lookup is on its way
        answerIn(0);
        await inBox(d, code);
        await wait(500);
        create(d);
        expect(bills()).toMatchObject([
          [
            { productId: "p5", qty: 1 },
            { productId: second, qty: 1 },
          ],
        ]);
      },
    );

    it.each([1, 3])(
      "a slow scan of B in A's field, then A %i times in the box, faster: 1 of B and those of A",
      async (times) => {
        const d = await openDialog();
        await inBox(d, "AC-100");
        answerIn(400);
        act(() => field(d).focus());
        wedge("AC-200");
        await wait(20); // its lookup is on its way
        answerIn(0);
        await userEvent.click(box(d));
        for (let n = 0; n < times; n++) {
          wedge("AC-100");
          await wait(40);
        }
        await wait(600);
        create(d);
        expect(bills()).toMatchObject([
          [
            { productId: "p1", qty: 1, unitCost: 2.5 },
            { productId: "p5", qty: times, unitCost: 41.25 },
          ],
        ]);
      },
    );

    /** The totals master sends: a line on the bill counts at its own cost, however its code is looked up. */
    describe.each([
      ["a code that is unknown", "AC-999"],
      ["A again", ""],
    ])("%s, slow in A's field, then A in the box", (_field, slow) => {
      it.each([
        ["a cost typed per box", "AC-100", { cost: "7" }, 1, 14],
        ["a cost typed per box", "AC-100", { cost: "7" }, 3, 28],
        ["a cost typed per piece", "AC-101", { cost: "1.5" }, 1, 3],
        ["a cost typed per piece", "AC-101", { cost: "1.5" }, 3, 6],
        ["no typed cost", "AC-100", {}, 1, 82.5],
        ["no typed cost", "AC-100", {}, 3, 165],
        ["boxes of 10 and their cost", "AC-100", { pack: "10", cost: "80" }, 1, 121.25],
        ["boxes of 10 and their cost", "AC-100", { pack: "10", cost: "80" }, 3, 203.75],
        ["pieces and their cost", "AC-100", { pack: "1", cost: "1.5" }, 1, 42.75],
        ["pieces and their cost", "AC-100", { pack: "1", cost: "1.5" }, 3, 125.25],
      ])("%s (%s, %j) %i times: %d", async (_name, code, line, times, total) => {
        const typed: { pack?: string; cost?: string } = line;
        const d = await openDialog();
        await inBox(d, code);
        if (typed.pack) type(d, /^Pcs\/case/, typed.pack);
        if (typed.cost) type(d, /Cost/, typed.cost);
        answerIn(400);
        act(() => field(d).focus());
        wedge(slow || code);
        await wait(20); // its lookup is on its way
        answerIn(0);
        await userEvent.click(box(d));
        for (let n = 0; n < times; n++) {
          wedge(code);
          await wait(40);
        }
        await wait(900);
        create(d);
        const items: Array<{ qty: number; unitCost: number }> = bills()[0];
        expect(items.reduce((sum, i) => sum + i.qty * i.unitCost, 0)).toBe(total);
        expect(items.reduce((sum, i) => sum + i.qty, 0)).toBe(1 + times);
      });
    });

    describe("every state a line can be in when the box places a scan", () => {
      afterEach(() => void delete CODES["CASE-1"]);
      const [A, B, D] = ["AC-100", "AC-200", "AC-400"];
      const letters: Record<string, string> = { p5: "A", p1: "B", p9: "D", p3: "Lime", p7: "C" };
      const add = (d: HTMLElement) =>
        fireEvent.click(within(d).getByRole("button", { name: /Add Item/ }));
      const remove = (d: HTMLElement, line: number) =>
        fireEvent.click(within(d).getAllByRole("button", { name: "" })[line]);
      const cost = (d: HTMLElement, line: number, value: string) =>
        fireEvent.change(within(d).getAllByLabelText(/Cost/)[line], { target: { value } });
      const boxScan = async (d: HTMLElement, ...codes: string[]) => {
        await userEvent.click(box(d));
        for (const code of codes) {
          wedge(code);
          await wait(40);
        }
      };
      /** A scanner in the line's own field, its lookup on its way. */
      const slow = async (d: HTMLElement, line: number, code: string, ms = 400) => {
        answerIn(ms);
        act(() => field(d, line).focus());
        wedge(code);
        await wait(20);
        answerIn(0);
      };
      /** The line's camera button, its lookup on its way. */
      const camera = async (d: HTMLElement, line: number, product?: object) => {
        if (product) CODES["CASE-1"] = product;
        answerIn(400);
        fireEvent.click(
          within(d).getAllByRole("button", { name: "scan into product field" })[line],
        );
        await wait(20);
        answerIn(0);
      };
      type Steps = (d: HTMLElement) => Promise<unknown>;
      const withA =
        (steps: Steps): Steps =>
        async (d) => {
          await inBox(d, A);
          await steps(d);
        };
      const twoA =
        (line: number, ...codes: string[]): Steps =>
        async (d) => {
          await inBox(d, A);
          add(d);
          await scanIntoField(d, COLA, 1);
          answerIn(0);
          cost(d, 0, "7");
          await slow(d, line, "AC-999");
          await boxScan(d, ...codes);
        };
      const count = (d: HTMLElement, line: number, value: string) =>
        fireEvent.change(within(d).getAllByLabelText(/^Qty/)[line], { target: { value } });
      const pack = (d: HTMLElement, value: string) => type(d, /^Pcs\/case/, value);
      /** Line 1 is A, an unknown code slow in its field, A in the box. */
      const counted = (steps: Steps) =>
        withA(async (d) => {
          await slow(d, 0, "AC-999");
          await boxScan(d, A);
          await steps(d);
        });
      /** The same, with the cost typed while the box looks A up. */
      const typing = (first: string, ...then: string[]) =>
        withA(async (d) => {
          await slow(d, 0, "AC-999", 700);
          answerIn(150);
          press(d, A);
          cost(d, 0, first);
          await wait(300);
          for (const value of then) cost(d, 0, value);
        });
      it.each<[string, Steps, string]>([
        ["counted up, then 5 typed", counted(async (d) => count(d, 0, "5")), "A5 = 206.25"],
        [
          "counted up, 5 typed after the unknown code's answer",
          counted(async (d) => (await wait(600), count(d, 0, "5"))),
          "A5 = 206.25",
        ],
        [
          "counted up, the 1 of 12 typed at the unknown code's answer",
          counted(async (d) => (count(d, 0, "1"), await wait(600), count(d, 0, "12"))),
          "A12 = 495",
        ],
        ["counted up, then case size 6", counted(async (d) => pack(d, "6")), "A2 = 82.5"],
        [
          "its cost cleared, counted up, then 7 typed",
          withA(
            async (d) => (
              cost(d, 0, ""),
              await slow(d, 0, "AC-999"),
              await boxScan(d, A),
              cost(d, 0, "7")
            ),
          ),
          "A2 = 14",
        ],
        ["counted up while its cost is cleared, then 7.50", typing("", "7.50"), "A2 = 15"],
        ["counted up at the 7 of 7.50", typing("7", "7.", "7.5", "7.50"), "A2 = 15"],
        ["counted up at the 1 of 12.50", typing("1", "12", "12.", "12.5", "12.50"), "A2 = 25"],
        [
          "a product without a cost, counted up, then 5 as its cost",
          withA(async (d) => {
            await inBox(d, "AC-300");
            await slow(d, 1, "AC-999");
            await boxScan(d, "AC-300");
            cost(d, 1, "5");
          }),
          "A1 C2 = 51.25",
        ],
        [
          "PIN: a product without a cost, its field looks up B, then it in the box",
          withA(async (d) => {
            await inBox(d, "AC-300");
            await slow(d, 1, B);
            await boxScan(d, "AC-300");
          }),
          "A1 B2 = 46.25",
        ],
        [
          "PIN: count 0, its field looks up B, A in the box 3 times before the answer",
          withA(async (d) => {
            count(d, 0, "0");
            await slow(d, 0, B, 2000);
            await boxScan(d, A, A, A);
            await wait(2000);
          }),
          "B3 = 7.5",
        ],
        [
          "its field looks up B, A in the box 3 times",
          withA(async (d) => (await slow(d, 0, B), boxScan(d, A, A, A))),
          "B1 A3 = 126.25",
        ],
        [
          "7 typed, its field looks up B, A in the box",
          withA(async (d) => (cost(d, 0, "7"), await slow(d, 0, B), boxScan(d, A))),
          "B1 A1 = 14",
        ],
        ["filled with it", withA((d) => boxScan(d, A)), "A2 = 82.5"],
        ["filled with another", withA((d) => boxScan(d, D)), "A1 D1 = 53.25"],
        ["its cost typed", withA(async (d) => (cost(d, 0, "7"), boxScan(d, A))), "A2 = 14"],
        ["empty, the only one", (d) => boxScan(d, D), "D1 = 12"],
        ["empty, the second", withA(async (d) => (add(d), boxScan(d, D))), "A1 D1 = 53.25"],
        [
          "empty, the second, a cost typed",
          withA(async (d) => (add(d), cost(d, 1, "7"), boxScan(d, D))),
          "refused",
        ],
        [
          "empty, its camera looks up B",
          withA(async (d) => (add(d), await camera(d, 1, BAG), boxScan(d, D))),
          "A1 B1 D1 = 55.75",
        ],
        [
          "the same, D twice",
          withA(async (d) => (add(d), await camera(d, 1, BAG), boxScan(d, D, D))),
          "A1 B1 D2 = 67.75",
        ],
        [
          "the same, D in the box first",
          withA(async (d) => {
            add(d);
            answerIn(150);
            press(d, D);
            await camera(d, 1, BAG);
          }),
          "A1 B1 D1 = 55.75",
        ],
        [
          "the same, A in the box",
          withA(async (d) => (add(d), await camera(d, 1, BAG), boxScan(d, A))),
          "A2 B1 = 85",
        ],
        [
          "empty, its camera looks up an unknown code",
          withA(async (d) => (add(d), await camera(d, 1), boxScan(d, D))),
          "refused",
        ],
        [
          "empty, its camera's code failed before",
          withA(async (d) => (add(d), await camera(d, 1), await wait(900), boxScan(d, D))),
          "A1 D1 = 53.25",
        ],
        [
          "empty, its field looks up B",
          withA(async (d) => (add(d), await slow(d, 1, B), boxScan(d, D))),
          "A1 B1 D1 = 55.75",
        ],
        [
          "the only one, its field looks up B",
          async (d) => (await slow(d, 0, B), boxScan(d, D)),
          "B1 D1 = 14.5",
        ],
        [
          "the only one, its camera looks up B",
          async (d) => (await camera(d, 0, BAG), boxScan(d, D)),
          "B1 = 2.5",
        ],
        [
          "the only one, its camera looks up B, D twice",
          async (d) => (await camera(d, 0, BAG), boxScan(d, D, D)),
          "B1 D1 = 14.5",
        ],
        [
          "the only one, its camera looks up an unknown code, D twice",
          async (d) => (await camera(d, 0), boxScan(d, D, D)),
          "D2 = 24",
        ],
        [
          "A, its field looks up B, D in the box",
          withA(async (d) => (await slow(d, 0, B), boxScan(d, D))),
          "B1 D1 = 14.5",
        ],
        [
          "A, its code failed before",
          withA(async (d) => (await slow(d, 0, "AC-999"), await wait(900), boxScan(d, A))),
          "A2 = 82.5",
        ],
        [
          "A, its lookup failed before, D in the box",
          withA(async (d) => (await slow(d, 0, "AC-500"), await wait(900), boxScan(d, D))),
          "A1 D1 = 53.25",
        ],
        [
          "A, a near match open at the box",
          withA(async (d) => (await inBox(d, "AC-LIM"), boxScan(d, A))),
          "A2 = 82.5",
        ],
        [
          "empty, a near match open at the box, added",
          withA(async (d) => (add(d), await inBox(d, "AC-LIM"), on("Add")(d))),
          "A1 Lime1 = 46.25",
        ],
        [
          "empty, its camera looks up B, a near match added",
          withA(
            async (d) => (await inBox(d, "AC-LIM"), add(d), await camera(d, 1, BAG), on("Add")(d)),
          ),
          "A1 B1 Lime1 = 48.75",
        ],
        [
          "removed while its field looks up B",
          withA(async (d) => {
            await inBox(d, D);
            await slow(d, 0, B);
            remove(d, 0);
            await boxScan(d, A);
          }),
          "D1 A1 = 53.25",
        ],
        [
          "removed while the box looks its product up",
          withA(async (d) => {
            await inBox(d, D);
            answerIn(200);
            press(d, A);
            await wait(20);
            remove(d, 0);
          }),
          "D1 A1 = 53.25",
        ],
        [
          "a line above removed while the camera looks up B",
          withA(async (d) => {
            await inBox(d, A);
            add(d);
            add(d);
            await camera(d, 2, BAG);
            remove(d, 1);
            await boxScan(d, D);
          }),
          "A2 B1 D1 = 97",
        ],
        ["two of A at 7.00 and 41.25, the first looks up", twoA(0, A), "A2 A1 = 55.25"],
        ["the same, 3 times", twoA(0, A, A, A), "A4 A1 = 69.25"],
        ["the same, the second looks up", twoA(1, A), "A2 A1 = 55.25"],
      ])("%s", async (_name, steps, expected) => {
        const d = await openDialog();
        await steps(d);
        await wait(900);
        create(d);
        const items: Array<{ productId: string; qty: number; unitCost: number }> = bills()[0] ?? [];
        const lines = items.map((i) => letters[i.productId] + i.qty).join(" ");
        const total = items.reduce((sum, i) => sum + i.qty * i.unitCost, 0);
        expect(items.length ? `${lines} = ${total}` : "refused").toBe(expected);
      });
    });

    it("scans of B and A in one field, B answered, then B in the box: one of each", async () => {
      const d = await openDialog();
      await inBox(d, "AC-100");
      for (const [code, ms] of [
        ["AC-200", 100],
        ["AC-100", 600],
      ] as const) {
        answerIn(ms);
        act(() => field(d).focus());
        wedge(code);
        await wait(20); // its lookup is on its way
      }
      await wait(200);
      expect(field(d)).toHaveValue("Acme Bag");
      answerIn(0);
      await inBox(d, "AC-200");
      await wait(600);
      create(d);
      expect(bills()).toMatchObject([
        [
          { productId: "p5", qty: 1 },
          { productId: "p1", qty: 1 },
        ],
      ]);
    });

    const [A1, B1, LIME1] = [
      { productId: "p5", qty: 1, unitCost: 41.25 },
      { productId: "p1", qty: 1, unitCost: 2.5 },
      { productId: "p3", qty: 1, unitCost: 5 },
    ];
    const on = (name: string) => async (d: HTMLElement) =>
      void (await userEvent.click(within(d).getByRole("button", { name })));
    const cancelNear = async (d: HTMLElement) => {
      const near = within(d).getByRole("group", { name: "Did you mean" });
      await userEvent.click(within(near).getByRole("button", { name: "Cancel" }));
    };
    const nobody = async () => {};
    /** Line 1 holds A. `first` is scanned in the box, `code` in line 1's field, the person acts, it fails, then B. */
    it.each([
      [
        "A in the box: 85.00",
        "",
        "AC-999",
        async (d: HTMLElement) => {
          await userEvent.click(box(d));
          wedge("AC-100");
        },
        [{ ...A1, qty: 2 }, B1],
      ],
      [
        "a click in the box: 43.75",
        "",
        "AC-999",
        async (d: HTMLElement) => void (await userEvent.click(box(d))),
        [A1, B1],
      ],
      ["a near match added: 48.75", "AC-LIM", "AC-999", on("Add"), [A1, LIME1, B1]],
      ["a near match cancelled: 43.75", "AC-LIM", "AC-999", cancelNear, [A1, B1]],
      [
        "a click on the box's words: 43.75",
        "",
        "AC-999",
        async (d: HTMLElement) => void (await userEvent.click(within(d).getByText("Scan item:"))),
        [A1, B1],
      ],
      ["Clear: 43.75", "AC-998", "AC-999", on("Clear codes not added"), [A1, B1]],
      ["PIN: nothing, B replaces the line: 2.50", "", "AC-999", nobody, [B1]],
      ["nothing, the lookup itself failed: 2.50", "", "AC-500", nobody, [B1]],
    ])(
      "a code that fails late in line 1, then B at the cursor: %s",
      async (_name, first, code, person, items) => {
        const d = await openDialog();
        await inBox(d, "AC-100");
        if (first) await inBox(d, first);
        answerIn(200);
        act(() => field(d).focus());
        wedge(code);
        await wait(20); // its lookup is on its way
        await person(d);
        await wait(700);
        answerIn(0);
        wedge("AC-200");
        await wait(200);
        create(d);
        expect(bills()).toMatchObject([items]);
      },
    );

    it.each([
      ["12 typed on line 2: 12 of B", 2, "12", [A1, { ...B1, qty: 12 }]],
      ["an empty line between two: B in that line", 3, "", [A1, B1, A1]],
    ])("PIN: a code that fails late, then B: %s", async (_name, lines, qty, items) => {
      const d = await openDialog();
      await inBox(d, "AC-100");
      for (let n = 1; n < lines; n++)
        fireEvent.click(within(d).getByRole("button", { name: /Add Item/ }));
      if (qty) fireEvent.change(within(d).getAllByLabelText(/^Qty/)[1], { target: { value: qty } });
      if (lines === 3) await scanIntoField(d, COLA, 2);
      answerIn(200);
      act(() => field(d, 1).focus());
      wedge("AC-999");
      await wait(700);
      answerIn(0);
      wedge("AC-200");
      await wait(200);
      create(d);
      expect(bills()).toMatchObject([items]);
    });

    it("PIN: an unknown camera code in the empty line, a box scan meanwhile: the bill saves", async () => {
      const d = await openDialog();
      answerIn(200);
      fireEvent.click(within(d).getByRole("button", { name: "scan into product field" }));
      await wait(20); // its lookup is on its way
      answerIn(0);
      await inBox(d, "AC-200");
      await wait(400);
      create(d);
      expect(bills()).toMatchObject([[{ productId: "p1", qty: 1 }]]);
    });

    it("Create waiting for a scan says why beside the button", async () => {
      const d = await openDialog();
      await inBox(d, "AC-100");
      answerIn(200);
      const beside = within(d).getByRole("button", { name: "Create bill" }).parentElement!;
      press(d, "AC-200");
      expect(beside).not.toHaveTextContent("Looking up");
      create(d);
      expect(beside).toHaveTextContent("Looking up 1 code…");
      await wait(400);
      expect(bills()).toHaveLength(1);
      expect(beside).not.toHaveTextContent("Looking up");
    });

    it("PIN: a product picked by hand while the field looks its code up is one", async () => {
      const d = await openDialog();
      answerIn(300);
      act(() => field(d).focus());
      wedge("AC-100");
      await pick(d, "Acme Cola");
      await wait(500);
      create(d);
      expect(bills()).toMatchObject([[{ productId: "p5", qty: 1 }]]);
    });

    it("PIN: Create while the line's own field looks up a code sends it as it stood", async () => {
      const d = await openDialog();
      await inBox(d, "AC-100");
      answerIn(200);
      act(() => field(d).focus());
      wedge("AC-200");
      create(d);
      await wait(300);
      await settle();
      expect(bills()).toMatchObject([[{ productId: "p5", qty: 1, unitCost: 41.25 }]]);
    });

    it("a cost typed while the line's own field looks up a code stays", async () => {
      const d = await openDialog();
      await inBox(d, "AC-100");
      answerIn(200);
      act(() => field(d).focus());
      wedge("AC-200");
      type(d, /Cost/, "7");
      await wait(300);
      create(d);
      expect(bills()).toMatchObject([[{ productId: "p1", qty: 1, unitCost: 7 }]]);
    });

    it("the box says how many codes it looks up", async () => {
      const d = await openDialog();
      answerIn(200);
      press(d, "AC-100");
      const sign = within(d).getByText("Looking up 1 code…");
      expect(sign.closest('[aria-live="polite"]')).not.toBeNull();
      press(d, "AC-100");
      expect(sign).toHaveTextContent("Looking up 2 codes…");
      await wait(300);
      expect(within(d).queryByText(/Looking up/)).toBeNull();
    });

    it("Clear is as high as a finger", async () => {
      const d = await openDialog();
      await inBox(d, "AC-999");
      expect(within(d).getByRole("button", { name: "Clear codes not added" })).toHaveClass(
        "min-h-11",
      );
    });

    describe("Create waits for a scan", () => {
      async function waiting(code: string, first = true) {
        const d = await openDialog();
        if (first) await inBox(d, "AC-100");
        answerIn(200);
        press(d, code);
        create(d);
        expect(bills()).toHaveLength(0);
        return d;
      }

      it.each([
        ["leaving the page sends the bill as it stands, once", false, 1],
        ["PIN: Cancel, then leaving the page, sends nothing", true, 0],
      ])("%s", async (_name, cancel, count) => {
        const d = await waiting("AC-100");
        if (cancel) fireEvent.click(within(d).getByRole("button", { name: "Cancel" }));
        cleanup();
        await wait(300);
        expect(bills()).toHaveLength(count);
        if (count) expect(bills()).toMatchObject([[{ productId: "p5", qty: 1 }]]);
      });

      it("a product with no cost is left off that bill and named", async () => {
        const d = await waiting("AC-300");
        await wait(300);
        await settle();
        expect(bills()).toHaveLength(1);
        expect(bills()[0]).toHaveLength(1);
        expect(bills()[0][0]).toMatchObject({ productId: "p5", qty: 1 });
        expect(screen.getAllByText("Not on this bill, no cost: Acme New")[0]).toBeInTheDocument();
        expect(within(d).queryByText("Cost is required.")).toBeNull();
      });

      it("the same when Create is pressed again after that product landed", async () => {
        const d = await openDialog();
        await inBox(d, "AC-100");
        answerIn(100);
        press(d, "AC-300");
        answerIn(400);
        press(d, "AC-100");
        fireEvent.submit(d.querySelector("form") as HTMLFormElement);
        await wait(200);
        fireEvent.submit(d.querySelector("form") as HTMLFormElement);
        await wait(400);
        await settle();
        expect(bills()).toHaveLength(1);
        expect(bills()[0]).toHaveLength(1);
        expect(bills()[0][0]).toMatchObject({ productId: "p5", qty: 2 });
      });

      it("a line that held another product goes as it stood when a no-cost one lands in it", async () => {
        const d = await openDialog();
        await inBox(d, "AC-100");
        answerIn(200);
        act(() => field(d).focus());
        wedge("AC-300");
        create(d);
        await wait(300);
        await settle();
        expect(bills()).toMatchObject([[{ productId: "p5", qty: 1, unitCost: 41.25 }]]);
      });

      it("PIN: alone on the bill it is refused, as without the wait", async () => {
        const d = await waiting("AC-300", false);
        await wait(300);
        await settle();
        expect(bills()).toHaveLength(0);
        expect(within(d).getByText("Cost is required.")).toBeInTheDocument();
      });
    });
  });
});

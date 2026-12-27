import * as React from "react";
import { act, screen, within, fireEvent, waitFor, renderWithProviders } from "@/test-utils/render";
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
// The line's own Product field: a scanner typing into it (or its camera) reports the code here.
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: ({ onScan }: { onScan: (code: string, source: "field") => void }) => (
    <button type="button" onClick={() => onScan("CASE-1", "field")}>
      scan into product field
    </button>
  ),
}));

const COLA = { id: "p5", name: "Acme Cola", unit: "piece", averageCost: "8.25", unitsPerBox: 5 };
const BAG = { id: "p1", name: "Acme Bag", unit: "piece", averageCost: "2.5", unitsPerBox: 1 };
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [COLA, BAG] } }),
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
  it("after a scan into a line's own Product field the cursor is back in the scan box", async () => {
    const d = await openDialog();
    within(d)
      .getByPlaceholderText(/Search product/)
      .focus();
    fireEvent.click(within(d).getByRole("button", { name: "scan into product field" }));
    await waitFor(() => expect(within(d).getByLabelText("Pcs/case")).toHaveValue(5));
    await waitFor(() => expect(box(d)).toHaveFocus());
  });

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

  it("A5: the same product scanned in its line's own field adds 1, cursor to the scan box", async () => {
    const d = await openDialog();
    await pick(d, "Acme Bag");
    fireEvent.click(within(d).getByRole("button", { name: /Add Item/ }));
    await scanIntoField(d, COLA, 1);
    await scanIntoField(d, COLA, 1);
    expect(field(d, 1)).toHaveValue("Acme Cola");
    expect(box(d)).toHaveFocus();
    expect(sent(d)).toMatchObject([
      { productId: "p1", qty: 1 },
      { productId: "p5", qty: 2 },
    ]);
  });

  it("A3+A5: a piece code in a case line's own field adds a piece line", async () => {
    const d = await openDialog();
    await scan(d);
    await scanIntoField(d, { ...COLA, scanMatch: { levels: ["UNIT"] } });
    expect(sent(d)).toMatchObject([
      { qty: 1, packSize: 5 },
      { qty: 1, unitCost: 8.25 },
    ]);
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

  it("late answer: an earlier line removed meanwhile, it still counts on its own line", async () => {
    const { d, held, fromField } = await twoLinesHeld();
    await fromField(1);
    fireEvent.click(d.querySelector("[data-bill-line] button.h-9") as HTMLElement);
    await act(async () => held[0](COLA));
    await settle();
    expect(sent(d)).toMatchObject([{ productId: "p5", qty: 2 }]);
  });

  it("late answers: two in one render both count", async () => {
    const { d, held, fromField } = await twoLinesHeld();
    await fromField(0);
    await fromField(1);
    await act(async () => {
      held[0](BAG);
      held[1](COLA);
    });
    await settle();
    expect(sent(d)).toMatchObject([{ qty: 2 }, { qty: 2 }]);
  });

  it("late answer: a quantity typed in the same render counts", async () => {
    const { d, held, fromField } = await twoLinesHeld();
    await fromField(1);
    await act(async () => {
      fireEvent.change(within(d).getAllByLabelText(/^Qty/)[1], { target: { value: "7" } });
      held[0](COLA);
    });
    await settle();
    expect(sent(d)).toMatchObject([{ qty: 1 }, { qty: 8 }]);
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

  it("two products scanned into one empty line before the first answer: two lines", async () => {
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
    expect(sent(d)).toMatchObject([
      { productId: "p5", qty: 1 },
      { productId: "p1", qty: 1 },
    ]);
  });

  it("an answer that comes while the next code is typed into the field leaves the cursor", async () => {
    const d = await openDialog();
    const lookups = hold();
    field(d).focus();
    fireEvent.click(within(d).getByRole("button", { name: "scan into product field" }));
    fireEvent.change(field(d), { target: { value: "0123" } });
    await lookups.release();
    await settle();
    expect(field(d)).toHaveFocus();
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

    it("4 scans of A in the box, then B in the line's field: 1 of B", async () => {
      const d = await openDialog();
      await inBox(d, 4);
      await intoField(d, BAG);
      expect(sent(d)).toMatchObject([{ productId: "p1", qty: 1 }]);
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
});

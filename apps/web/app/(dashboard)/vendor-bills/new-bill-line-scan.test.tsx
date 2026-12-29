import * as React from "react";
import { act, cleanup } from "@testing-library/react";
import { screen, within, fireEvent, waitFor, renderWithProviders } from "@/test-utils/render";
import ExpensesPage from "./page";
import { play, type StoryForm } from "./line-scan-stories.test-kit";

/** W-3302: a scan in a line's own field on New bill, and what the scan box still lacked. */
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
let mockCamera = "";
/** The real button, for the scanner's keys, and beside it a press that ends as a camera scan does. */
jest.mock("@/components/BarcodeScannerButton", () => {
  const { BarcodeScannerButton: Real } = jest.requireActual("@/components/BarcodeScannerButton");
  return {
    BarcodeScannerButton: (props: { onScan: (code: string) => void; title?: string }) => (
      <>
        <Real {...props} />
        <button type="button" onClick={() => props.onScan(mockCamera)}>
          camera: {props.title}
        </button>
      </>
    ),
  };
});

const COLA = { id: "cola", name: "Acme Cola", unit: "piece", averageCost: "8.25", unitsPerBox: 5 };
const BAG = { id: "bag", name: "Acme Bag", unit: "piece", averageCost: "2.5", unitsPerBox: 1 };
const CRATE = {
  id: "crate",
  name: "Acme Crate",
  unit: "piece",
  averageCost: "0.50",
  unitsPerBox: 24,
};
const mockProducts = [COLA, BAG, CRATE];
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: mockProducts } }),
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

const level = (code: string, ...levels: string[]) => ({ scanMatch: { code, levels } });
const FOUND: Record<string, object> = {
  "COLA-CASE": { ...COLA, ...level("COLA-CASE", "BOX") },
  "COLA-1": COLA,
  "BAG-01": BAG,
  "7": BAG,
  "100001": COLA,
  "200002": BAG,
  "300003": CRATE,
  "CRATE-PC": { ...CRATE, ...level("CRATE-PC", "UNIT") },
  // Its stored average is really a box cost: 24 x 12.00 is far above the 15.00 a box sells at (W-2135).
  "BULK-PC": {
    ...{ ...CRATE, id: "bulk", name: "Acme Bulk", averageCost: "12", pricePerUnit: "15" },
    ...level("BULK-PC", "UNIT"),
  },
};
/** What the search gives for a code that is no product's own. */
let near: Record<string, object[]>;
let answers: Array<() => void>;
beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  near = {};
  answers = [];
  mockCreateBill.mockImplementation((_bill, on) => on?.onSuccess?.({ id: "b1" }));
  mockGet.mockImplementation((url: string, opts?: { params?: { scanCode?: string } }) => {
    const code = /^\/products\/barcode\/(.+)$/.exec(url)?.[1];
    if (!code) return Promise.resolve({ data: { data: near[opts?.params?.scanCode ?? ""] ?? [] } });
    return new Promise((resolve, reject) =>
      answers.push(() =>
        FOUND[code]
          ? resolve({ data: FOUND[code] })
          : reject({ response: { status: code === "DOWN" ? 500 : 404 } }),
      ),
    );
  });
});

const settle = () => act(() => new Promise<void>((done) => setTimeout(done, 0)));
async function answer(n = answers.length) {
  answers.splice(0, n).forEach((a) => a());
  await settle();
}
async function openForm() {
  fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
  const dialog = await screen.findByRole("dialog", { name: /New supplier bill/ });
  fireEvent.change(within(dialog).getAllByRole("combobox")[0], { target: { value: "s1" } });
  const [, due] = Array.from(dialog.querySelectorAll('input[type="date"]'));
  fireEvent.change(due, { target: { value: "2026-12-30" } });
  return dialog;
}
function open() {
  renderWithProviders(<ExpensesPage />);
  return openForm();
}
const fields = () => screen.getAllByPlaceholderText<HTMLInputElement>(/Search product/);
const box = () => screen.getByPlaceholderText<HTMLInputElement>(/Scan barcode/);
const button = (name: string | RegExp, n = 0) => screen.getAllByRole("button", { name })[n];
const create = () => fireEvent.click(button("Create bill"));

/** As a scanner does it: each character lands at the cursor (over a selection), then the end key. */
function scan(
  input: HTMLInputElement,
  code: string,
  { slow = false, end = "Enter" }: { slow?: boolean; end?: string } = {},
) {
  if (document.activeElement !== input) act(() => input.focus());
  for (const key of code) {
    if (!slow) fireEvent.keyDown(input, { key });
    const [from, to] = [input.selectionStart ?? 0, input.selectionEnd ?? 0];
    const { value } = input;
    fireEvent.change(input, { target: { value: value.slice(0, from) + key + value.slice(to) } });
    input.setSelectionRange(from + 1, from + 1);
  }
  return fireEvent.keyDown(input, { key: end });
}
async function pick(name: string, line = 0) {
  const field = fields()[line];
  fireEvent.focus(field);
  const own = () => within(document.getElementById(field.getAttribute("aria-controls")!)!);
  await waitFor(() => own().getByRole("option", { name: new RegExp(name) }));
  fireEvent.mouseDown(own().getByRole("option", { name: new RegExp(name) }));
}
const count = (line: number, value: string) =>
  fireEvent.change(document.getElementById(`vb-qty-${line}`)!, { target: { value } });
const empty = (line: number) => fireEvent.change(fields()[line], { target: { value: "" } });
/** The bin of a line: the last button of its row of figures. */
const remove = (line: number) =>
  fireEvent.click(
    document.getElementById(`vb-qty-${line}`)!.closest(".grid")!.querySelector(":scope > button")!,
  );
const sent = () =>
  mockCreateBill.mock.calls[0]?.[0].items.map(
    (i: { productId: string; qty: number; unitCost: number; packSize?: number }) =>
      `${i.productId} ${i.qty} x ${i.unitCost}${i.packSize ? ` pack ${i.packSize}` : ""}`,
  );
/** What each line shows: its field, count, case size and cost. */
const shown = () =>
  fields().map((f, i) =>
    [f, ...["qty", "pack", "cost"].map((k) => document.getElementById(`vb-${k}-${i}`))]
      .map((el) => (el as HTMLInputElement).value)
      .join(" | "),
  );

describe("a scan in a line's own field", () => {
  it.each([
    ["fast", false],
    ["slowly", true],
  ])("the line's own case code three times, %s: 4 on the same line", async (_n, slow) => {
    await open();
    await pick("Acme Cola");
    for (let n = 0; n < 3; n++) scan(fields()[0], "COLA-CASE", { slow });
    expect(fields()[0]).toHaveValue("Acme Cola");
    await answer();
    expect(shown()).toEqual(["Acme Cola | 4 | 5 | 41.2500"]);
    expect(fields()[0]).toHaveFocus();
    create();
    expect(sent()).toEqual(["cola 4 x 41.25 pack 5"]);
  });

  it("another product's code is a line of its own", async () => {
    await open();
    await pick("Acme Cola");
    count(0, "3");
    scan(fields()[0], "BAG-01");
    await answer();
    expect(screen.getByText("Added Acme Bag")).toBeVisible();
    create();
    expect(sent()).toEqual(["cola 3 x 41.25 pack 5", "bag 1 x 2.5"]);
  });

  it("a code scanned with the cursor inside the product's name is read whole", async () => {
    await open();
    await pick("Acme Cola");
    act(() => fields()[0].focus());
    fields()[0].setSelectionRange(3, 3);
    scan(fields()[0], "BAG-01", { slow: true });
    await answer();
    expect(shown()).toEqual(["Acme Cola | 1 | 5 | 41.2500", "Acme Bag | 1 |  | 2.5000"]);
  });

  it("a field emptied by hand takes the product, at the same count", async () => {
    await open();
    await pick("Acme Cola");
    count(0, "3");
    empty(0);
    scan(fields()[0], "BAG-01");
    await answer();
    create();
    expect(sent()).toEqual(["bag 3 x 2.5"]);
  });

  it("emptied, then its own code: the same product, named again, and the next scan counts", async () => {
    await open();
    await pick("Acme Cola");
    empty(0);
    scan(fields()[0], "COLA-CASE");
    await answer();
    expect(shown()).toEqual(["Acme Cola | 1 | 5 | 41.2500"]);
    scan(fields()[0], "COLA-CASE");
    await answer();
    expect(shown()).toEqual(["Acme Cola | 2 | 5 | 41.2500"]);
  });

  it("emptied, then two codes faster than the answers: one takes the line, the other is added", async () => {
    await open();
    await pick("Acme Cola");
    empty(0);
    scan(fields()[0], "COLA-CASE");
    scan(fields()[0], "BAG-01");
    await answer();
    expect(shown()).toEqual(["Acme Cola | 1 | 5 | 41.2500", "Acme Bag | 1 |  | 2.5000"]);
  });

  it("emptied, an unknown code, then a known one: it takes the line", async () => {
    await open();
    await pick("Acme Cola");
    empty(0);
    scan(fields()[0], "NO-SUCH-1", { slow: true });
    await answer();
    scan(fields()[0], "BAG-01", { slow: true });
    await answer();
    expect(shown()).toEqual(["Acme Bag | 1 |  | 2.5000"]);
  });

  it("an unknown code answered while the next one is being typed leaves that one alone", async () => {
    await open();
    scan(fields()[0], "NO-SUCH", { slow: true });
    fireEvent.change(fields()[0], { target: { value: "BAG" } });
    await answer();
    expect(fields()[0]).toHaveValue("BAG");
    expect(screen.getByText("Item not found: NO-SUCH")).toBeInTheDocument();
  });

  it("two empty lines: the scanned one takes it, also when the first is removed before the answer", async () => {
    await open();
    fireEvent.click(button("Add Item"));
    count(1, "2");
    scan(fields()[1], "BAG-01");
    remove(0);
    await answer();
    expect(shown()).toEqual(["Acme Bag | 2 |  | 2.5000"]);
  });

  it("a line that moved up to the scanned one's place is left alone", async () => {
    await open();
    fireEvent.click(button("Add Item"));
    fireEvent.click(button("Add Item"));
    await pick("Acme Bag", 2);
    scan(fields()[1], "COLA-CASE");
    remove(0);
    await answer();
    expect(shown()).toEqual(["Acme Cola | 1 | 5 | 41.2500", "Acme Bag | 1 |  | 2.5000"]);
  });

  it("the scanned line itself removed: its scan goes with it", async () => {
    await open();
    fireEvent.click(button("Add Item"));
    await pick("Acme Bag");
    scan(fields()[1], "COLA-CASE");
    remove(1);
    await answer();
    expect(shown()).toEqual(["Acme Bag | 1 |  | 2.5000"]);
    expect(screen.queryByText("Added Acme Cola")).toBeNull();
  });

  /** Two lines of Cola, `a` and `b` of them. */
  async function twins(a: string, b: string) {
    await open();
    await pick("Acme Cola");
    count(0, a);
    fireEvent.click(button("Add Item"));
    await pick("Acme Cola", 1);
    count(1, b);
  }

  it("two lines of Cola, the second emptied, scanned and removed: the first stays as it was", async () => {
    await twins("7", "2");
    empty(1);
    scan(fields()[1], "BAG-01");
    remove(1);
    await answer();
    expect(shown()).toEqual(["Acme Cola | 7 | 5 | 41.2500"]);
  });

  it("two lines of Cola, the first emptied and scanned, then another product picked: the pick stays", async () => {
    await twins("2", "7");
    empty(0);
    scan(fields()[0], "CRATE-PC");
    fireEvent.change(fields()[0], { target: { value: "Bag" } });
    await pick("Acme Bag");
    await answer();
    expect(shown()).toEqual(["Acme Bag | 2 |  | 2.5000", "Acme Cola | 7 | 5 | 41.2500"]);
  });

  it("two lines of Cola, the second emptied and scanned, a line above removed: it lands in its own", async () => {
    await twins("7", "2");
    fireEvent.click(button("Add Item"));
    await pick("Acme Cola", 2);
    empty(2);
    scan(fields()[2], "BAG-01");
    remove(0);
    await answer();
    expect(shown()).toEqual(["Acme Cola | 2 | 5 | 41.2500", "Acme Bag | 1 |  | 2.5000"]);
  });

  it("an emptied line and two codes, answered in the wrong order: each its own line", async () => {
    await open();
    await pick("Acme Cola");
    count(0, "3");
    empty(0);
    scan(fields()[0], "BAG-01");
    scan(fields()[0], "COLA-CASE");
    answers.reverse();
    await answer(1);
    await answer();
    expect(shown()).toEqual(["Acme Bag | 3 |  | 2.5000", "Acme Cola | 1 | 5 | 41.2500"]);
  });

  it("the box does not count on a line that waits for its scan", async () => {
    await open();
    await pick("Acme Cola");
    count(0, "3");
    empty(0);
    scan(fields()[0], "BAG-01");
    scan(box(), "COLA-CASE");
    answers.reverse();
    await answer(1);
    await answer();
    expect(shown()).toEqual(["Acme Bag | 3 |  | 2.5000", "Acme Cola | 1 | 5 | 41.2500"]);
  });

  it("the camera in an only, empty line, and a box scan answered first: both are on the bill", async () => {
    mockCamera = "BAG-01";
    await open();
    fireEvent.click(button("camera: Scan product barcode"));
    scan(box(), "COLA-CASE");
    answers.reverse();
    await answer(1);
    await answer();
    expect(shown()).toEqual(["Acme Bag | 1 |  | 2.5000", "Acme Cola | 1 | 5 | 41.2500"]);
  });

  it("two codes one right after the other in an empty line are both on the bill", async () => {
    await open();
    scan(fields()[0], "COLA-1", { slow: true });
    scan(fields()[0], "7", { slow: true });
    await answer();
    expect(shown().sort()).toEqual(["Acme Bag | 1 |  | 2.5000", "Acme Cola | 1 | 5 | 41.2500"]);
  });

  it("a piece code gives an empty line one piece, a typed cost and pack stay", async () => {
    await open();
    scan(fields()[0], "CRATE-PC");
    await answer();
    expect(shown()).toEqual(["Acme Crate | 1 |  | 0.5000"]);
    fireEvent.click(button("Add Item"));
    fireEvent.change(document.getElementById("vb-cost-1")!, { target: { value: "9" } });
    scan(fields()[1], "COLA-CASE");
    await answer();
    expect(shown()[1]).toBe("Acme Cola | 1 |  | 9");
  });

  it("a piece code whose stored average is a box cost: one piece, the cost left to type", async () => {
    await open();
    scan(fields()[0], "BULK-PC");
    await answer();
    expect(shown()).toEqual(["Acme Bulk | 1 |  | "]);
    create();
    expect(mockCreateBill).not.toHaveBeenCalled();
  });

  it("a short code typed slowly is looked up on Enter", async () => {
    await open();
    scan(fields()[0], "7", { slow: true });
    await answer();
    expect(shown()).toEqual(["Acme Bag | 1 |  | 2.5000"]);
  });

  it("an unknown code in an empty line opens its list with Create; over a product it is offered", async () => {
    near = { "NEAR-1": [BAG] };
    await open();
    scan(fields()[0], "NEAR-1");
    await answer();
    expect(
      screen.getByText("No product found for NEAR-1. The line keeps the text."),
    ).toBeInTheDocument();
    expect(screen.getByText(/Create "NEAR-1"/)).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Did you mean" })).toBeNull();
    await pick("Acme Cola");
    scan(fields()[0], "NEAR-1");
    await answer();
    expect(fields()[0]).toHaveValue("Acme Cola");
    fireEvent.click(button("Add"));
    expect(shown()).toEqual(["Acme Cola | 1 | 5 | 41.2500", "Acme Bag | 1 |  | 2.5000"]);
  });

  it("an answer to a closed form is not on the next one", async () => {
    await open();
    scan(fields()[0], "BAG-01");
    fireEvent.click(button("Cancel"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await openForm();
    await answer();
    expect(shown()).toEqual([" | 1 |  | "]);
  });
});

describe("one scan counts once", () => {
  const BAG_1 = "Acme Bag | 1 |  | 2.5000";
  const enter = () => fireEvent.keyDown(fields()[0], { key: "Enter" });

  it("the scanned product tapped in the open list before the answer", async () => {
    await open();
    scan(fields()[0], "BAG-01");
    await pick("Acme Bag");
    await answer();
    expect(shown()).toEqual([BAG_1]);
  });

  it.each([
    ["typed over the code", ["Bag"]],
    ["typed after clearing the field", ["", "Bag"]],
  ])("its name %s and the product tapped, then the answer", async (_n, texts) => {
    await open();
    scan(fields()[0], "BAG-01");
    texts.forEach((value) => fireEvent.change(fields()[0], { target: { value } }));
    await pick("Acme Bag");
    await answer();
    expect(shown()).toEqual([BAG_1]);
  });

  it("the line's camera, then the product picked before the answer", async () => {
    mockCamera = "BAG-01";
    await open();
    fireEvent.click(button("camera: Scan product barcode"));
    await pick("Acme Bag");
    await answer();
    expect(shown()).toEqual([BAG_1]);
  });

  it("a line with Cola: Bag scanned, its name typed there and Bag tapped, then the answer", async () => {
    await open();
    await pick("Acme Cola");
    scan(fields()[0], "BAG-01");
    fireEvent.change(fields()[0], { target: { value: "Bag" } });
    await pick("Acme Bag");
    await answer();
    expect(shown()).toEqual([BAG_1]);
  });

  it("scanned, tapped, scanned again is 2", async () => {
    await open();
    scan(fields()[0], "BAG-01");
    await pick("Acme Bag");
    scan(fields()[0], "BAG-01");
    await answer();
    expect(shown()).toEqual(["Acme Bag | 2 |  | 2.5000"]);
  });

  it("tapped, then Create at once: sent once, and no code is named as left out", async () => {
    await open();
    scan(fields()[0], "BAG-01");
    await pick("Acme Bag");
    await settle();
    create();
    await answer();
    expect(mockCreateBill).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual(["bag 1 x 2.5"]);
    expect(screen.queryByText("The bill was created without this item.")).toBeNull();
  });

  it.each([
    ["a fast scanner", false],
    ["a code typed by hand", true],
  ])("%s, Enter twice", async (_n, slow) => {
    await open();
    scan(fields()[0], "BAG-01", { slow });
    enter();
    await answer();
    expect(shown()).toEqual([BAG_1]);
  });

  it("Enter twice in an emptied field", async () => {
    await open();
    await pick("Acme Cola");
    empty(0);
    scan(fields()[0], "BAG-01");
    enter();
    await answer();
    expect(shown()).toEqual([BAG_1]);
  });

  it.each(["BAG-01", "7"])("the same code %s scanned twice, fast, is 2", async (code) => {
    await open();
    scan(fields()[0], code);
    scan(fields()[0], code);
    await answer();
    expect(shown()).toEqual(["Acme Bag | 2 |  | 2.5000"]);
  });

  it("a code overtaken by the next one still counts when the next one is tapped", async () => {
    await open();
    scan(fields()[0], "COLA-CASE");
    scan(fields()[0], "BAG-01");
    await pick("Acme Bag");
    await answer();
    expect(shown()).toEqual([BAG_1, "Acme Cola | 1 | 5 | 41.2500"]);
  });

  it("Enter after a failed lookup looks the code up again", async () => {
    await open();
    scan(fields()[0], "DOWN");
    await answer();
    enter();
    expect(answers).toHaveLength(1);
  });
});

describe("free text in a line", () => {
  const FREIGHT = "No product found for Freight. The line keeps the text.";
  const listed = () => fields()[0].getAttribute("aria-expanded");

  it("Enter, then on to the count: the answer leaves the list shut", async () => {
    await open();
    scan(fields()[0], "Freight", { slow: true });
    const qty = document.getElementById("vb-qty-0")!;
    fireEvent.blur(fields()[0], { relatedTarget: qty });
    act(() => qty.focus());
    expect(listed()).toBe("false");
    await answer();
    expect(screen.getByText(FREIGHT)).toBeInTheDocument();
    expect(listed()).toBe("false");
    expect(shown()).toEqual(["Freight | 1 |  | "]);
  });

  it("typed on after Enter: the words stay, before the answer and after it", async () => {
    await open();
    scan(fields()[0], "Freight", { slow: true });
    scan(fields()[0], " i", { slow: true, end: "n" });
    expect(fields()[0]).toHaveValue("Freight i");
    await answer();
    expect(shown()).toEqual(["Freight i | 1 |  | "]);
  });

  it("the cursor still in the field: the list opens", async () => {
    await open();
    scan(fields()[0], "Freight", { slow: true });
    await answer();
    expect(screen.getByText(FREIGHT)).toBeInTheDocument();
    expect(listed()).toBe("true");
  });
});

describe("the first focus of the window", () => {
  const { matchMedia } = window;
  afterEach(() => void (window.matchMedia = matchMedia));

  it("is the scan box, so a scan before any click counts", async () => {
    await open();
    expect(box()).toHaveFocus();
    scan(document.activeElement as HTMLInputElement, "BAG-01");
    await answer();
    expect(shown()).toEqual(["Acme Bag | 1 |  | 2.5000"]);
  });

  it("is the window itself on a phone, where a field would open the keyboard", async () => {
    window.matchMedia = ((query: string) => ({ matches: query.includes("coarse") })) as never;
    const dialog = await open();
    expect(dialog).toHaveFocus();
  });
});

describe("Create with a lookup out", () => {
  it.each([
    ["the box", box],
    ["a line", () => fields()[1]],
  ])("from %s, found: one bill, with it", async (_name, from) => {
    await open();
    await pick("Acme Cola");
    fireEvent.click(button("Add Item"));
    if (_name === "the box") remove(1);
    scan(from(), "BAG-01");
    create();
    await settle();
    expect(mockCreateBill).not.toHaveBeenCalled();
    expect(button("Create bill")).toBeDisabled();
    expect(button("Cancel")).toBeEnabled();
    await answer();
    expect(mockCreateBill).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual(["cola 1 x 41.25 pack 5", "bag 1 x 2.5"]);
    expect(screen.queryByText("The bill was created without this item.")).toBeNull();
  });

  it("not found: one bill without it, and both sentences", async () => {
    await open();
    await pick("Acme Cola");
    scan(box(), "NO-SUCH");
    create();
    expect(mockCreateBill).not.toHaveBeenCalled();
    await answer();
    expect(mockCreateBill).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual(["cola 1 x 41.25 pack 5"]);
    expect(screen.getAllByText("Item not found: NO-SUCH").length).toBeGreaterThan(0);
    expect(screen.getByText("The bill was created without this item.")).toBeInTheDocument();
  });

  it("not found, and the bill is refused: nothing says it was created", async () => {
    await open();
    scan(box(), "NO-SUCH");
    create();
    await answer();
    expect(mockCreateBill).not.toHaveBeenCalled(); // its only line is empty
    expect(screen.getByText("Item not found: NO-SUCH")).toBeInTheDocument();
    expect(screen.queryByText("The bill was created without this item.")).toBeNull();
  });

  describe("no answer in 6 seconds", () => {
    /** Create waits for BAG-01 and gives up; the answer is still out. */
    async function giveUp(from: () => HTMLInputElement, bills = 1) {
      await open();
      await pick("Acme Cola");
      if (bills === 0) fireEvent.click(button("Add Item"));
      scan(from(), "BAG-01");
      jest.useFakeTimers();
      try {
        create();
        await act(() => jest.advanceTimersByTimeAsync(5_900));
        expect(mockCreateBill).not.toHaveBeenCalled();
        await act(() => jest.advanceTimersByTimeAsync(200));
      } finally {
        jest.useRealTimers();
      }
      expect(mockCreateBill).toHaveBeenCalledTimes(bills);
    }
    const COLA_ONLY = ["cola 1 x 41.25 pack 5"];
    const formGone = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    it("one bill without it, and the code is named", async () => {
      await giveUp(box);
      expect(sent()).toEqual(COLA_ONLY);
      expect(screen.getByText("The bill was created without this item.")).toBeInTheDocument();
      expect(screen.getByText("No answer for BAG-01.")).toBeInTheDocument();
    });

    it.each([
      ["the box", box],
      ["a line", () => fields()[0]],
    ])(
      "scanned in %s, answered after the bill is saved: not on it, nor on the next",
      async (_n, from) => {
        await giveUp(from);
        await formGone();
        await openForm();
        await answer();
        expect(mockCreateBill).toHaveBeenCalledTimes(1);
        expect(shown()).toEqual([" | 1 |  | "]);
      },
    );

    it("answered while the bill is being saved: not sent, not on the next, still named", async () => {
      let done = () => {};
      mockCreateBill.mockImplementation((_b, on) => (done = () => on.onSuccess({ id: "b1" })));
      await giveUp(box);
      await answer();
      expect(mockCreateBill).toHaveBeenCalledTimes(1);
      expect(sent()).toEqual(COLA_ONLY);
      act(() => done());
      expect(screen.getByText("No answer for BAG-01.")).toBeInTheDocument();
      await formGone();
      await openForm();
      expect(shown()).toEqual([" | 1 |  | "]);
    });

    it("scanned in an empty line: the bill is refused for that line, and the late answer fills it", async () => {
      await giveUp(() => fields()[1], 0);
      expect(screen.queryByText("The bill was created without this item.")).toBeNull();
      await answer();
      create();
      expect(sent()).toEqual([...COLA_ONLY, "bag 1 x 2.5"]);
    });

    it("the bill is refused: the next Create waits for the code again, then sends it", async () => {
      mockCreateBill.mockImplementationOnce((_b, on) => on.onError({ response: { status: 500 } }));
      await giveUp(box);
      create();
      await settle();
      expect(mockCreateBill).toHaveBeenCalledTimes(1);
      await answer();
      expect(mockCreateBill).toHaveBeenCalledTimes(2);
      expect(mockCreateBill.mock.calls[1][0].items).toHaveLength(2);
      expect(screen.queryByText("The bill was created without this item.")).toBeNull();
    });
  });

  it("the window closed while Create waits: nothing is sent, also not from the next form", async () => {
    await open();
    await pick("Acme Cola");
    scan(box(), "BAG-01");
    create();
    fireEvent.click(button("Cancel"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await answer();
    await openForm();
    await settle();
    expect(mockCreateBill).not.toHaveBeenCalled();
  });
});

describe("the scan box", () => {
  const offer = () => screen.queryByRole("group", { name: "Did you mean" });

  it("a near match stays when a later code is found", async () => {
    near = { "NEAR-1": [BAG] };
    await open();
    scan(box(), "NEAR-1");
    scan(box(), "COLA-CASE");
    await answer(1);
    expect(offer()).toHaveTextContent("Did you mean Acme Bag?");
    await answer();
    expect(offer()).toHaveTextContent("Did you mean Acme Bag?");
    expect(shown()).toEqual(["Acme Cola | 1 | 5 | 41.2500"]);
  });

  it("two near matches: the oldest first, with its code, then the other", async () => {
    near = { "NEAR-1": [BAG], "NEAR-2": [CRATE] };
    await open();
    scan(box(), "NEAR-1");
    scan(box(), "NEAR-2");
    await answer();
    expect(offer()).toHaveTextContent("Did you mean Acme Bag?");
    expect(screen.getByText(/^NEAR-1/)).toHaveTextContent("NEAR-1 · 1 more after this");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(offer()).toHaveTextContent("Did you mean Acme Crate?");
    expect(screen.getByText(/^NEAR-2/)).toHaveTextContent(/^NEAR-2$/);
    fireEvent.click(button("Add"));
    expect(offer()).toBeNull();
    expect(shown()).toEqual(["Acme Crate | 1 | 24 | 12.0000"]);
  });

  it("Tab after a code counts it and keeps the cursor; Tab in an empty box goes on", async () => {
    await open();
    expect(scan(box(), "COLA-CASE", { end: "Tab" })).toBe(false); // the browser does not move on
    await answer();
    expect(shown()).toEqual(["Acme Cola | 1 | 5 | 41.2500"]);
    expect(box()).toHaveValue("");
    expect(fireEvent.keyDown(box(), { key: "Tab" })).toBe(true);
  });

  it("a failed lookup names its code", async () => {
    await open();
    scan(box(), "DOWN");
    await answer();
    expect(screen.getByText("Scan lookup failed for DOWN. Scan it again.")).toBeInTheDocument();
  });

  it.each([
    ["the box's", "camera: Scan with the camera"],
    ["a line's", "camera: Scan product barcode"],
  ])("%s camera counts, and the cursor stays out of the box", async (_name, name) => {
    mockCamera = "BAG-01";
    await open();
    await pick("Acme Cola");
    button(name).focus();
    fireEvent.click(button(name));
    await answer();
    await act(() => new Promise<void>((done) => setTimeout(done, 80)));
    expect(shown()).toEqual(["Acme Cola | 1 | 5 | 41.2500", "Acme Bag | 1 |  | 2.5000"]);
    expect(box()).not.toHaveFocus();
  });
});

describe("random stories: as with answers at once, or the person's own later act wins", () => {
  const NAMES = ["Acme Cola", "Acme Bag", "Acme Crate"];
  const form: StoryForm & { canEmpty: true } = {
    canEmpty: true,
    async open(lines) {
      await open();
      for (const [i, line] of lines.entries()) {
        if (i > 0) fireEvent.click(button("Add Item"));
        if (!line) continue;
        await pick(`Acme ${line.name}`, i);
        count(i, String(line.qty));
        if (line.emptied) empty(i);
      }
    },
    scan: (at, code) => void scan(at === "box" ? box() : fields()[at], code),
    async answer(n) {
      answers[n]();
      await settle();
    },
    bin: remove,
    async pick(at, name, typed) {
      if (typed) fireEvent.change(fields()[at], { target: { value: name } });
      await pick(`Acme ${name}`, at);
    },
    filled: (at) => NAMES.includes(fields()[at].value),
    async totals() {
      const rows = shown().map((line) => line.split(" | "));
      return NAMES.map((name) =>
        rows.reduce((sum, [field, qty]) => (field === name ? sum + Number(qty) : sum), 0),
      ).map((sum, i) => `${NAMES[i]} ${sum}`);
    },
  };
  const again = () => {
    cleanup();
    window.localStorage.clear();
    answers = [];
  };
  const seeds = Array.from({ length: Number(process.env.SCAN_STORIES ?? 25) }, (_, i) => i + 1);

  it.each(seeds)(
    "story %i",
    async (seed) => {
      const { story, got, right } = await play(form, seed, again);
      expect({ story, bill: got }).toEqual({ story, bill: right });
    },
    20_000,
  );
});

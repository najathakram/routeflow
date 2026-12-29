import * as React from "react";
import { act } from "@testing-library/react";
import { screen, within, fireEvent, waitFor, renderWithProviders } from "@/test-utils/render";
import ExpensesPage from "./page";

/** W-3302: what the scan box of New bill still lacked; a line's own field stays as it was. */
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
  "BAG-01": BAG,
  "CRATE-PC": { ...CRATE, ...level("CRATE-PC", "UNIT") },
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

/** Every expected value here is what the field did before W-3302 (cab4455d88). */
describe("a line's own field is as before", () => {
  /** Keys as a person or a slow scanner sends them. */
  const type = (text: string, end = "Enter") => scan(fields()[0], text, { slow: true, end });
  const cursor = (at: number) => fields()[0].setSelectionRange(at, at);

  it.each([
    ["the missing 3 of 01245", "01245", 3, "3", "012345"],
    ["the missing 5 at the end", "01234", 5, "5", "012345"],
    ["more words after a number", "Pallet 2", 8, " of 4", "Pallet 2 of 4"],
    ["more words after a word", "Freight", 7, " in", "Freight in"],
  ])("text typed on after Enter stays: %s", async (_n, text, at, more, whole) => {
    await open();
    type(text);
    await answer();
    cursor(at);
    type(more, "Shift");
    expect(fields()[0]).toHaveValue(whole);
  });

  it("text typed fast, Enter, then typed on", async () => {
    await open();
    scan(fields()[0], "Freight");
    await answer();
    type(" in", "Shift");
    expect(shown()).toEqual(["Freight in | 1 |  | "]);
  });

  it("a code scanned in it takes the line; Create does not wait for it", async () => {
    await open();
    scan(fields()[0], "BAG-01");
    await answer();
    expect(shown()).toEqual(["Acme Bag | 1 |  | 2.5000"]);
    scan(fields()[0], "COLA-CASE");
    create();
    expect(mockCreateBill).toHaveBeenCalledTimes(1);
  });
});

describe("the first focus of the window", () => {
  const { matchMedia } = window;
  afterEach(() => void (window.matchMedia = matchMedia));

  it("is the scan box, so a scan before any click counts", async () => {
    await open();
    expect(screen.getByLabelText("Scan barcode or enter SKU then Enter…")).toHaveFocus();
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
  it("found: one bill, with it", async () => {
    await open();
    await pick("Acme Cola");
    scan(box(), "BAG-01");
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
    async function giveUp(...later: string[]) {
      await open();
      await pick("Acme Cola");
      jest.useFakeTimers();
      try {
        ["BAG-01", ...later].forEach((code) => scan(box(), code));
        await act(() => jest.advanceTimersByTimeAsync(0));
        answers.splice(1).forEach((a) => a());
        create();
        await act(() => jest.advanceTimersByTimeAsync(5_900));
        expect(mockCreateBill).not.toHaveBeenCalled();
        await act(() => jest.advanceTimersByTimeAsync(200));
      } finally {
        jest.useRealTimers();
      }
      expect(mockCreateBill).toHaveBeenCalledTimes(1);
    }
    const COLA_ONLY = ["cola 1 x 41.25 pack 5"];
    const formGone = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    it("one bill without it, and the code is named", async () => {
      await giveUp();
      expect(sent()).toEqual(COLA_ONLY);
      expect(screen.getByText("The bill was created without this item.")).toBeInTheDocument();
      expect(screen.getByText("BAG-01 was not added in time.")).toBeInTheDocument();
    });

    it("the codes scanned after it are on the bill", async () => {
      await giveUp("CRATE-PC", "COLA-CASE");
      expect(sent()).toEqual(["cola 2 x 41.25 pack 5", "crate 1 x 0.5"]);
      expect(screen.getByText("BAG-01 was not added in time.")).toBeInTheDocument();
    });

    it("answered after the bill is saved: not on it, nor on the next", async () => {
      await giveUp();
      await formGone();
      await openForm();
      await answer();
      expect(mockCreateBill).toHaveBeenCalledTimes(1);
      expect(shown()).toEqual([" | 1 |  | "]);
    });

    it("answered while the bill is being saved: not sent, not on the next, still named", async () => {
      let done = () => {};
      mockCreateBill.mockImplementation((_b, on) => (done = () => on.onSuccess({ id: "b1" })));
      await giveUp();
      await answer();
      expect(mockCreateBill).toHaveBeenCalledTimes(1);
      expect(sent()).toEqual(COLA_ONLY);
      act(() => done());
      expect(screen.getByText("BAG-01 was not added in time.")).toBeInTheDocument();
      await formGone();
      await openForm();
      expect(shown()).toEqual([" | 1 |  | "]);
    });

    it("the bill is refused: the next Create waits for the code again, then sends it", async () => {
      mockCreateBill.mockImplementationOnce((_b, on) => on.onError({ response: { status: 500 } }));
      await giveUp();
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

  it.each([
    ["count", "vb-qty-0", "5"],
    ["cost", "vb-cost-0", "9"],
    ["count, emptied again", "vb-qty-0", ""],
  ])(
    "a typed %s in the only empty line: the scan takes the line, Create goes",
    async (_n, id, value) => {
      await open();
      fireEvent.change(document.getElementById(id)!, { target: { value } });
      scan(box(), "BAG-01");
      await answer();
      expect(shown()).toEqual(["Acme Bag | 1 |  | 2.5000"]);
      create();
      expect(sent()).toEqual(["bag 1 x 2.5"]);
    },
  );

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
    expect(screen.getByText("DOWN: Scan lookup failed — try again")).toBeInTheDocument();
  });

  it("answers in the wrong order: the lines are in the order of the scans, and it says what came last", async () => {
    await open();
    scan(box(), "COLA-CASE");
    scan(box(), "BAG-01");
    answers.reverse();
    await answer(1);
    expect(shown()).toEqual([" | 1 |  | "]);
    await answer();
    expect(shown()).toEqual(["Acme Cola | 1 | 5 | 41.2500", "Acme Bag | 1 |  | 2.5000"]);
    expect(screen.getByText("Added Acme Bag").closest("[aria-live=polite]")).toBeVisible();
  });

  it("one without an answer holds the next for 6 seconds only", async () => {
    await open();
    jest.useFakeTimers();
    try {
      scan(box(), "COLA-CASE");
      scan(box(), "BAG-01");
      answers.pop()!();
      await act(() => jest.advanceTimersByTimeAsync(6_000));
    } finally {
      jest.useRealTimers();
    }
    expect(shown()).toEqual(["Acme Bag | 1 |  | 2.5000"]);
    await answer();
    expect(shown()).toEqual(["Acme Bag | 1 |  | 2.5000", "Acme Cola | 1 | 5 | 41.2500"]);
  });

  it("an answer to a closed form is not on the next one, and leaves its cursor alone", async () => {
    await open();
    scan(box(), "BAG-01");
    scan(box(), "NO-SUCH");
    fireEvent.click(button("Cancel"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await openForm();
    button("Cancel").focus();
    await answer();
    await act(() => new Promise<void>((done) => setTimeout(done, 80)));
    expect(shown()).toEqual([" | 1 |  | "]);
    expect(button("Cancel")).toHaveFocus();
  });

  it("the camera counts, and the cursor stays out of the box", async () => {
    const name = "camera: Scan with the camera";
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

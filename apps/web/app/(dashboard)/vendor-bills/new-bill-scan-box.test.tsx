import * as React from "react";
import { act, createEvent } from "@testing-library/react";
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
  "733000000011": { ...COLA, ...level("733000000011", "BOX") },
  "733000000028": { ...CRATE, ...level("733000000028", "UNIT") },
  "CRATE-1": BAG,
  "1042": { ...CRATE, ...level("1042", "UNIT") },
  ABC: BAG,
  "1099": { ...BAG, id: "free", name: "Acme Free", averageCost: null },
  "733000": BAG,
  "CRATE-10": { ...CRATE, ...level("CRATE-10", "UNIT") },
};
/** What the search gives for a code that is no product's own. */
let near: Record<string, object[]>;
let answers: Array<() => void>;
let down: string; // a code whose lookup fails
let noList: boolean;
let lag: ((code: string) => number) | null; // a lookup answers by itself after so many ms
beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  near = {};
  answers = [];
  down = "DOWN";
  noList = false;
  lag = null;
  mockCreateBill.mockImplementation((_bill, on) => on?.onSuccess?.({ id: "b1" }));
  mockGet.mockImplementation((url: string, opts?: { params?: { scanCode?: string } }) => {
    const code = /^\/products\/barcode\/(.+)$/.exec(url)?.[1];
    if (!code && (noList || opts!.params!.scanCode!.length > 64))
      // the API takes 64
      return Promise.reject(new Error("no network"));
    if (!code) return Promise.resolve({ data: { data: near[opts?.params?.scanCode ?? ""] ?? [] } });
    return new Promise((resolve, reject) => {
      const reply = () =>
        FOUND[code] && code !== down
          ? resolve({ data: FOUND[code] })
          : reject({ response: { status: code === down ? 500 : 404 } });
      if (lag) setTimeout(reply, lag(code));
      else answers.push(reply);
    });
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
  fireEvent.mouseUp(document.body); // a message waits while the mouse is down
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

  it("a code scanned in it takes the line; the next one counts, and Create waits for it (W-3584)", async () => {
    await open();
    scan(fields()[0], "BAG-01");
    await answer();
    expect(shown()).toEqual(["Acme Bag | 1 |  | 2.5000"]);
    scan(fields()[0], "COLA-CASE");
    create();
    expect(mockCreateBill).not.toHaveBeenCalled();
    await answer();
    expect(sent()).toEqual(["bag 1 x 2.5", "cola 1 x 41.25 pack 5"]);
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

/** W-3592: keys at `gap` ms, with the time in the event as a browser gives it. Only a `wait` rests. */
let at = 0;
async function wait(ms: number) {
  at += ms;
  await act(() => jest.advanceTimersByTimeAsync(ms));
}
async function keys(text: string, gap = 10) {
  for (const key of text) {
    await wait(gap);
    put(box().value + key);
  }
}
/** The box's text after one key, one paste or one edit. */
function put(value: string) {
  const event = createEvent.change(box(), { target: { value } });
  Object.defineProperty(event, "timeStamp", { value: at });
  fireEvent(box(), event);
}
async function reply(n = answers.length) {
  answers.splice(0, n).forEach((a) => a());
  await wait(0);
}

describe("a scanner that sends no end key", () => {
  const A = "733000000011";
  const B = "733000000028";
  const NONE = " | 1 |  | ";
  const COLA_1 = "Acme Cola | 1 | 5 | 41.2500";
  const COLA_2 = "Acme Cola | 2 | 5 | 41.2500";
  const CRATE_1 = "Acme Crate | 1 |  | 0.5000";
  const PRESS = "Press Enter to add it.";
  const LOOK_UP = "Press Enter to look up all that is in the box.";
  const line = () => document.querySelector("p[aria-live=polite]")!.textContent;
  const key = (name: string) => fireEvent.keyDown(box(), { key: name });
  beforeEach(async () => {
    await open();
    jest.useFakeTimers();
  });
  afterEach(() => jest.useRealTimers());
  /** A scan, its rest and its answer. */
  async function count(code: string, gap?: number) {
    await keys(code, gap);
    await wait(300);
    await reply();
  }

  it.each([10, 80])("a code without an end key counts, %i ms a key", async (gap) => {
    await count(A, gap);
    expect(shown()).toEqual([COLA_1]);
    expect(box()).toHaveValue("");
    expect(line()).toBe("Added Acme Cola");
  });

  it("a code that comes in one piece counts", async () => {
    await wait(1_000);
    put(A);
    await wait(300);
    await reply();
    expect(shown()).toEqual([COLA_1]);
  });

  it("two codes without an end key, a second apart", async () => {
    await count(A);
    await wait(1_000);
    await count(B);
    expect(shown()).toEqual([COLA_1, CRATE_1]);
    expect(box()).toHaveValue("");
  });

  it.each([
    ["200 ms apart", 200],
    ["a second apart, the first answer still out", 1_000],
  ])("two codes %s both count, in their order", async (_n, pause) => {
    await keys(A);
    await wait(pause);
    await count(B);
    expect(shown()).toEqual([COLA_1, CRATE_1]);
    expect(box()).toHaveValue("");
  });

  it("the same code twice counts 2", async () => {
    await count(A);
    await count(A);
    expect(shown()).toEqual([COLA_2]);
  });

  it("a code without an end key, then Create at once", async () => {
    await keys(A);
    fireEvent.blur(box()); // the press on Create
    create();
    expect(mockCreateBill).not.toHaveBeenCalled();
    await reply();
    expect(sent()).toEqual(["cola 1 x 41.25 pack 5"]);
  });

  it("left while the question is out: asked once, counted once, also behind the same code", async () => {
    await keys("1" + A);
    await wait(500);
    put(A); // a hand edit: the first character is taken out
    await wait(500);
    await keys(A);
    await wait(300);
    fireEvent.blur(box());
    await reply();
    await wait(1_000);
    await reply();
    expect(shown()).toEqual([COLA_1]);
    expect(box()).toHaveValue(A);
  });

  it("an unknown code, then a good one, no end key", async () => {
    await count("999000111222");
    expect(line()).toBe("999000111222 is not on the bill. Press Enter to look it up.");
    await wait(1_000);
    await count(A);
    expect(shown()).toEqual([COLA_1]);
    expect(box()).toHaveValue("999000111222");
    expect(line()).toBe(
      "Added Acme Cola. 999000111222 is not on the bill. Press Enter to look it up.",
    );
  });

  /** The one message about text that stayed in the box. */
  const left = (text: string) => screen.queryAllByText(`Left in the scan box, not added: ${text}`);

  it("an unknown code, then Create at once: the bill goes without it and the code is named", async () => {
    await count(A);
    await keys("999000111222");
    fireEvent.blur(box());
    create();
    await reply();
    expect(sent()).toEqual(["cola 1 x 41.25 pack 5"]);
    expect(left("999000111222")).toHaveLength(1);
    expect(screen.queryByText("The bill was created without this item.")).toBeNull();
  });

  it("an unknown and a good code, then Create at once: the good one is sent, the other is named", async () => {
    await keys("999000111222");
    await wait(200);
    await keys(A);
    fireEvent.blur(box());
    create();
    await reply();
    expect(sent()).toEqual(["cola 1 x 41.25 pack 5"]);
    expect(left("999000111222")).toHaveLength(1);
    expect(screen.queryByText("The bill was created without this item.")).toBeNull();
  });

  it.each([
    ["two short codes", "1042", "1055"],
    ["an unknown code, then a short one", "999000111222", "A1234"],
  ])("%s in the box: Enter is not said to add it", async (_n, first, then) => {
    await count(first);
    await wait(1_000);
    await count(then);
    expect(line()).toBe(LOOK_UP);
  });

  it("Create by a tap that stays in the box, right after a scan: sent with it", async () => {
    await keys(A);
    create();
    expect(mockCreateBill).not.toHaveBeenCalled();
    await reply();
    expect(sent()).toEqual(["cola 1 x 41.25 pack 5"]);
  });

  it("a scan that ends just before the 6 seconds is named", async () => {
    await keys(A);
    await wait(1_000);
    await keys(B);
    create(); // no blur
    answers.shift(); // the first question never answers
    await reply();
    await wait(5_900);
    put(box().value + "999000111222");
    await wait(200);
    expect(sent()).toEqual(["crate 1 x 0.5"]);
    expect(left(`${A}999000111222`)).toHaveLength(1);
  });

  it("a scan behind typed text", async () => {
    await keys("12", 200);
    await wait(900);
    await count(A);
    expect(shown()).toEqual([COLA_1]);
    expect(box()).toHaveValue("12");
  });

  it("a scan over selected text is read whole", async () => {
    await keys("OLD", 200);
    await wait(900);
    put(A[0]);
    await count(A.slice(1));
    expect(shown()).toEqual([COLA_1]);
    expect(box()).toHaveValue("");
  });

  it.each([
    [
      "is saved, as an extra barcode",
      () => (near = { "CRATE-1": [{ barcodes: [{ code: "crate-10" }] }] }),
    ],
    ["may be among too many to see", () => (near = { "CRATE-1": Array(20).fill({ sku: "X" }) })],
    ["can't be looked up", () => (noList = true)],
  ])("a longer code %s: nothing counts until Enter", async (_n, given) => {
    given();
    await count("CRATE-1");
    expect(shown()).toEqual([NONE]);
    expect(box()).toHaveValue("CRATE-1");
    expect(line()).toBe(PRESS);
    key("Enter");
    await reply();
    expect(shown()).toEqual(["Acme Bag | 1 |  | 2.5000"]);
  });

  it("no network: nothing counts and the code stays", async () => {
    const working = mockGet.getMockImplementation()!;
    mockGet.mockRejectedValue(new Error("no network"));
    await count(A);
    expect(shown()).toEqual([NONE]);
    expect(box()).toHaveValue(A);
    expect(line()).toBe(`${A}: scan lookup failed. Press Enter to try again.`);
    mockGet.mockImplementation(working);
    key("Enter");
    await reply();
    expect(shown()).toEqual([COLA_1]);
    expect(box()).toHaveValue("");
  });

  it("a failed lookup, then the same item scanned again: 1, the failed one stays and is named", async () => {
    down = A;
    await count(A);
    down = "";
    await wait(1_000);
    await count(A);
    expect(shown()).toEqual([COLA_1]);
    expect(box()).toHaveValue(A);
    expect(line()).toBe(`Added Acme Cola. ${A}: scan lookup failed. Press Enter to try again.`);
  });

  it("a failed lookup is named also while a later scan is looked up", async () => {
    down = A;
    await keys(A);
    await wait(1_000);
    await keys(B);
    await wait(300);
    await reply(1);
    await wait(100);
    expect(screen.getAllByText(`Not on the bill: ${A}`).length).toBeGreaterThan(0);
  });

  it("two of three codes scanned at once stay: both are named", async () => {
    for (const code of ["999000111222", A, "888000111222"]) {
      await wait(200);
      await keys(code);
    }
    await wait(300);
    await reply();
    expect(
      screen.getAllByText("Not on the bill: 999000111222, 888000111222").length,
    ).toBeGreaterThan(0);
  });

  it("no answer for a code behind another: no Enter for both together", async () => {
    down = A + A;
    await keys(A);
    await wait(200);
    await count(A);
    expect(shown()).toEqual([NONE]);
    expect(line()).toBe("Scan lookup failed. Keep only one code in the box, then press Enter.");
  });

  it.each([
    ["is unknown", "888000111222", []],
    ["may go on", "CRATE-1", [{ sku: "CRATE-10" }]],
    ["has a near match", "NEAR-12", [BAG]],
  ])("a code that %s behind an unknown one: no Enter for both together", async (_n, code, rows) => {
    near = { [code]: rows };
    await count("999000111222");
    await wait(1_000);
    await count(code);
    expect(shown()).toEqual([NONE]);
    expect(line()).toBe(
      `${code} is not on the bill. Keep only this code in the box, then press Enter.`,
    );
    expect(screen.getAllByText(`Not on the bill: 999000111222, ${code}`).length).toBeGreaterThan(0);
  });

  it("a good code behind five unknown ones counts", async () => {
    const unknown = [1, 2, 3, 4, 5].map((n) => `999000111222${n}`);
    for (const code of [...unknown, A]) {
      await count(code);
      await wait(1_000);
    }
    expect(shown()).toEqual([COLA_1]);
    expect(box()).toHaveValue(unknown.join(""));
  });

  const named = () => screen.queryByText(/Not on the bill|without this item|not added/);

  it("two codes a second apart, then Create at once: both are sent, none is named", async () => {
    await keys(A);
    await wait(1_000);
    await keys(B);
    fireEvent.blur(box());
    create();
    await reply();
    expect(sent()).toEqual(["cola 1 x 41.25 pack 5", "crate 1 x 0.5"]);
    expect(named()).toBeNull();
  });

  it("the same, and the first question never answers: only its code is named", async () => {
    await keys(A);
    await wait(1_000);
    await keys(B);
    fireEvent.blur(box());
    create();
    answers.shift();
    await reply();
    await wait(6_000);
    expect(sent()).toEqual(["crate 1 x 0.5"]);
    expect(left(A)).toHaveLength(1);
    expect(screen.queryByText(new RegExp(`Not on the bill|${B}`))).toBeNull();
  });

  it("Enter while the question is out, the same code again, then Create: 2, none is named", async () => {
    await keys(A);
    await wait(300);
    key("Enter");
    await keys(A);
    fireEvent.blur(box());
    create();
    await reply();
    expect(sent()).toEqual(["cola 2 x 41.25 pack 5"]);
    expect(named()).toBeNull();
  });

  /** Scans one a second, 10 ms a key or in one piece. */
  async function steady(codes: string[], piece = false) {
    for (const code of codes) {
      if (piece) put(box().value + code);
      else await keys(code);
      await wait(1_000 - (piece ? 0 : 10 * code.length));
    }
  }
  const lookups = () => mockGet.mock.calls.filter(([url]) => /\/products\/barcode\//.test(url));

  it.each([800, 2_000])("25 scans one a second, answers of %i ms: 25", async (ms) => {
    lag = () => ms;
    await steady(
      Array.from({ length: 25 }, (_, i) => (i % 2 ? B : A)),
      true,
    );
    await wait(3_000);
    expect(shown()).toEqual(["Acme Cola | 13 | 5 | 41.2500", "Acme Crate | 12 |  | 0.5000"]);
    expect(box()).toHaveValue("");
    expect(lookups()).toHaveLength(25);
  });

  it("the same product 10 times, answers of 2 s: 10", async () => {
    lag = () => 2_000;
    await steady(Array(10).fill(A));
    await wait(3_000);
    expect(shown()).toEqual(["Acme Cola | 10 | 5 | 41.2500"]);
    expect(lookups()).toHaveLength(10);
  });

  it("answers in the wrong order: every scan counts, in the order of the scans", async () => {
    lag = (code) => (code === B ? 2_500 : 200);
    await steady([B, A, A]);
    await wait(3_000);
    expect(shown()).toEqual([CRATE_1, COLA_2]);
    expect(box()).toHaveValue("");
  });

  it("an unknown code in the middle stays alone and is named", async () => {
    lag = () => 1_500;
    await steady([A, "999000111222", B, A]);
    await wait(3_000);
    expect(shown()).toEqual([COLA_2, CRATE_1]);
    expect(box()).toHaveValue("999000111222");
    expect(line()).toMatch(/999000111222 is not on the bill\. Press Enter to look it up\.$/);
    expect(lookups()).toHaveLength(4);
  });

  it("an unknown code answered late does not name the good one behind it", async () => {
    lag = (code) => (code === B ? 200 : 1_500);
    await steady(["999000111222", B]);
    await wait(3_000);
    expect(shown()).toEqual([CRATE_1]);
    expect(box()).toHaveValue("999000111222");
    expect(screen.getAllByText(`Not on the bill: ${"999000111222"}`).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Not on the bill: .*733/)).toBeNull();
  });

  it("a scan that comes while an older answer is due is not cut", async () => {
    lag = () => 640; // the answer is there in the middle of the next scan
    await steady([A, B]);
    await wait(3_000);
    expect(shown()).toEqual([COLA_1, CRATE_1]);
    expect(box()).toHaveValue("");
  });

  it("a lookup that never answers holds the next scans 6 seconds, then they count", async () => {
    let first = true;
    lag = () => (first ? ((first = false), 1e9) : 300);
    await steady([A, B, B]);
    await wait(6_000);
    expect(shown()).toEqual(["Acme Crate | 2 |  | 0.5000"]);
    expect(box()).toHaveValue(A);
  });

  it("Create while the last of three is open: all three are sent", async () => {
    lag = () => 1_500;
    await steady([A, B, A]);
    fireEvent.blur(box());
    create();
    expect(mockCreateBill).not.toHaveBeenCalled();
    await wait(2_000);
    expect(sent()).toEqual(["cola 2 x 41.25 pack 5", "crate 1 x 0.5"]);
    expect(named()).toBeNull();
  });

  it("typed by hand, the line is said once and goes with the text", async () => {
    await keys("B", 400);
    await wait(300);
    for (const next of "AG-01 large") {
      await wait(100);
      put(box().value + next);
      expect(line()).toBe(LOOK_UP);
      await wait(300);
    }
    put("");
    expect(line()).toBe("");
  });

  it.each([400, 900])(
    "Enter %i ms late counts 1, not 2, whenever the answer comes",
    async (late) => {
      await keys(A);
      await wait(late);
      key("Enter"); // before the answer
      await reply();
      expect(shown()).toEqual([COLA_1]);
      await count(A);
      await wait(late - 300);
      key("Enter"); // after it
      await reply();
      expect(shown()).toEqual([COLA_2]);
      expect(box()).toHaveValue("");
    },
  );

  it("Enter in the moment of the answer finds an empty box", async () => {
    await keys(A);
    await wait(300);
    // Outside act, as in a browser: React renders later, in a task of its own.
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    env.IS_REACT_ACT_ENVIRONMENT = false;
    answers.splice(0).forEach((a) => a());
    for (let i = 0; i < 50 && box().value; i++) await Promise.resolve();
    env.IS_REACT_ACT_ENVIRONMENT = true;
    key("Enter");
    await reply();
    expect(shown()).toEqual([COLA_1]);
  });

  it("Freight, a pause, in: stays as typed", async () => {
    await keys("Freight", 60);
    await wait(900);
    expect(line()).toBe(LOOK_UP);
    await keys(" in", 60);
    await wait(900);
    expect(box()).toHaveValue("Freight in");
    expect(answers).toHaveLength(0);
  });

  it("CRATE-1, a pause, 0, Enter is CRATE-10 once", async () => {
    near = { "CRATE-1": [{ sku: "CRATE-10" }] };
    await count("CRATE-1");
    await keys("0");
    key("Enter");
    await wait(300);
    await reply();
    expect(shown()).toEqual([CRATE_1]);
    expect(box()).toHaveValue("");
  });

  it("Backspace while the lookup is out adds nothing", async () => {
    await keys("CRATE-10");
    await wait(300);
    put("CRATE-1");
    await reply();
    await wait(1_000);
    expect(answers).toHaveLength(0);
    expect(shown()).toEqual([NONE]);
    expect(box()).toHaveValue("CRATE-1");
  });

  it("a key typed while the lookup is out: the code is not taken from under it", async () => {
    await keys("CRATE-1");
    await wait(300);
    await keys("5");
    await reply();
    expect(shown()).toEqual([NONE]);
    expect(box()).toHaveValue("CRATE-15");
  });

  it("a near match is offered only after Enter", async () => {
    near = { "NEAR-12": [BAG] };
    await count("NEAR-12");
    expect(screen.queryByRole("group", { name: "Did you mean" })).toBeNull();
    expect(shown()).toEqual([NONE]);
    key("Enter");
    await reply();
    expect(screen.getByRole("group", { name: "Did you mean" })).toBeInTheDocument();
  });

  it("a code typed slowly waits for Enter, also when the box is left", async () => {
    await keys(A, 150);
    await wait(2_000);
    fireEvent.blur(box());
    expect(answers).toHaveLength(0);
    expect(line()).toBe(LOOK_UP);
    expect(box()).toHaveValue(A);
  });

  it("the window closed at once: nothing is asked later, nothing on the next form", async () => {
    await keys(A);
    fireEvent.click(button("Cancel"));
    await wait(1_000);
    expect(answers).toHaveLength(0);
    expect(mockCreateBill).not.toHaveBeenCalled();
  });

  /** Answers all that is asked, also what an answer leads to. */
  async function replyAll() {
    for (let i = 0; i < 5; i++) await reply();
  }

  it("an answer just before Create, not drawn yet: sent with it", async () => {
    scan(box(), A);
    // Outside act, as in a browser: React renders later, in a task of its own.
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    env.IS_REACT_ACT_ENVIRONMENT = false;
    answers.splice(0).forEach((a) => a());
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expect(shown()).toEqual([NONE]);
    button("Create bill").click();
    env.IS_REACT_ACT_ENVIRONMENT = true;
    await wait(100);
    expect(sent()).toEqual(["cola 1 x 41.25 pack 5"]);
    expect(mockCreateBill).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a short code", "1042", () => keys("1042")],
    ["a short code typed slowly", "1042", () => keys("1042", 220)],
    ["letters only", "ABC", () => keys("ABC")],
    ["a long code typed slowly", B, () => keys(B, 220)],
    ["a code cut by hand", "1042", async () => (await keys("10423"), put("1042"))],
    ["a code of a product without a cost", "1099", () => keys("1099")],
    ["an unknown short code", "1055", () => keys("1055")],
    ["text with a space", "acme bag", () => keys("acme bag")],
  ])("%s left in the box: sent on the first press, without it, named", async (_n, text, type) => {
    await count(A);
    await type();
    fireEvent.blur(box());
    create();
    expect(mockCreateBill).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual(["cola 1 x 41.25 pack 5"]);
    expect(answers).toHaveLength(0);
    await wait(1_000);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(left(text)).toHaveLength(1); // still there after the form
    expect(screen.queryByText("The bill was created without this item.")).toBeNull();
  });

  const cutCode = async () => {
    await keys(A.slice(0, 6));
    await wait(400);
    await keys(A.slice(6));
  };
  it.each([
    [
      "a code a longer one starts with",
      () => ((near = { "CRATE-1": [{ sku: "CRATE-10" }] }), keys("CRATE-1")),
      [],
      "CRATE-1",
    ],
    [
      "a short code, then a long one",
      async () => (await keys("1042"), await wait(200), await keys(B)),
      ["crate 1 x 0.5"],
      "1042",
    ],
    [
      "a long code, then a short one",
      async () => (await count(B), await wait(1_000), await keys("1042")),
      ["crate 1 x 0.5"],
      "1042",
    ],
    [
      "a short code typed behind a long one before its answer",
      async () => (await keys(B), await wait(1_000), await keys("1042")),
      [],
      `${B}1042`, // the keys may belong to the code, so it stays too
    ],
    [
      "a code cut by a pause, its first part saved too",
      () => ((near = { "733000": [{ sku: A }] }), cutCode()),
      [],
      A,
    ],
    ["a code cut by a pause", () => ((down = "733000"), cutCode()), [], A],
    [
      "1042 around an unknown scan",
      async () => {
        await keys("10");
        await wait(1_000);
        await count("999000111222");
        await wait(1_000);
        await keys("42");
      },
      [],
      "1099900011122242",
    ],
    [
      "an unknown code named a minute ago",
      async () => (await count("999000111222"), await wait(60_000)),
      [],
      "999000111222",
    ],
  ])("%s, then Create: named once, no wrong product", async (_n, type, lines, text) => {
    await pick("Acme Cola");
    await type();
    fireEvent.blur(box());
    create();
    await replyAll();
    expect(mockCreateBill).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual(["cola 1 x 41.25 pack 5", ...lines]);
    expect(left(text)).toHaveLength(1);
  });

  it("a short code typed, its item picked in the line, then Create: once, the text is named", async () => {
    await keys("1042");
    await pick("Acme Crate");
    create();
    await replyAll();
    expect(sent()).toEqual(["crate 1 x 12 pack 24"]);
    expect(left("1042")).toHaveLength(1);
  });

  it("the bill is refused: each Create names the text and it stays; cleared, it goes without a word", async () => {
    mockCreateBill.mockImplementation((_bill, on) => on?.onError?.(new Error("no")));
    await count(A);
    await keys("1055");
    for (const n of [1, 2]) {
      create();
      expect(mockCreateBill).toHaveBeenCalledTimes(n);
      expect(left("1055")).toHaveLength(n);
      expect(box()).toHaveValue("1055");
    }
    await wait(20_000); // both messages are gone
    mockCreateBill.mockImplementation((_bill, on) => on?.onSuccess?.({ id: "b1" }));
    put("");
    create();
    expect(mockCreateBill).toHaveBeenCalledTimes(3);
    expect(named()).toBeNull();
  });

  it.each([
    ["fails", () => ((down = B), (noList = true)), 0],
    ["never answers", () => (answers.push = () => 0), 6_000],
  ])("the lookup at Create %s: the bill goes and the code is named", async (_n, given, ms) => {
    await count(A);
    given();
    await keys(B);
    create();
    await replyAll();
    await wait(ms);
    expect(mockCreateBill).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual(["cola 1 x 41.25 pack 5"]);
    expect(left(B)).toHaveLength(1);
  });

  it("a scan without an answer, then a short code, then Create: one message with both", async () => {
    await count(B);
    await keys(A);
    await wait(1_000);
    await keys("1042");
    create();
    await wait(6_000);
    expect(sent()).toEqual(["crate 1 x 0.5"]);
    expect(left(`${A}1042`)).toHaveLength(1);
  });

  it("'Press Enter to add it.' goes when the code is cut by hand", async () => {
    near = { "CRATE-1": [{ sku: "CRATE-10" }] };
    await count("CRATE-1");
    expect(line()).toBe(PRESS);
    put("CRATE-");
    expect(line()).toBe("");
  });

  it("five unknown codes and a short one, then Create: one message with all of it", async () => {
    const unknown = [1, 2, 3, 4, 5].map((n) => `999000111222${n}`);
    for (const code of [A, ...unknown]) {
      await count(code);
      await wait(1_000);
    }
    await keys("1055");
    create();
    await replyAll();
    expect(mockCreateBill).toHaveBeenCalledTimes(1);
    expect(left(`${unknown.join("")}1055`)).toHaveLength(1);
  });
});

describe("a scan that starts in no field (W-3584)", () => {
  /** A key goes to the element with the cursor; what it types lands where the cursor is after it. */
  const key = (text: string) => fireEvent.keyDown(document.activeElement!, { key: text });
  const at = (el: HTMLElement) => act(() => el.focus());

  it("a key on a button moves the cursor to the scan box; the window over it keeps its own", async () => {
    await open();
    at(button("Add Item"));
    key("7");
    expect(document.activeElement).toBe(box());
    at(button("Add Item"));
    const dialog = screen.getByRole("dialog");
    dialog.setAttribute("aria-hidden", "true"); // as under another window
    key("7");
    expect(document.activeElement).not.toBe(box());
    dialog.removeAttribute("aria-hidden");
  });

  it("a key in Notes stays there, and Enter and shortcuts stay with a button", async () => {
    const dialog = await open();
    const notes = dialog.querySelector("textarea")!;
    at(notes);
    key("7");
    expect(document.activeElement).toBe(notes);
    const add = button("Add Item");
    at(add);
    key("Enter");
    fireEvent.keyDown(add, { key: "c", ctrlKey: true });
    expect(document.activeElement).toBe(add);
  });

  it("a scan in a date goes to the scan box and the date is put back; 8 digits by hand stay", async () => {
    await open();
    const date = screen.getByLabelText<HTMLInputElement>("Bill date");
    const was = date.value;
    at(date);
    for (const digit of "73300000") {
      key(digit);
      await act(() => new Promise((next) => setTimeout(next, 60))); // slower than any scanner
    }
    expect(document.activeElement).toBe(date);
    await act(() => new Promise((next) => setTimeout(next, 400)));
    key("7");
    fireEvent.change(date, { target: { value: "2026-07-01" } }); // what the browser makes of the 7
    for (const digit of "3300000") key(digit);
    expect(document.activeElement).toBe(box());
    expect(box().value).toBe("73300000");
    expect(date.value).toBe(was);
  });
});

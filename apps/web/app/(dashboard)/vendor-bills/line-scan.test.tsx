import * as React from "react";
import { act, createEvent } from "@testing-library/react";
import { screen, within, fireEvent, renderWithProviders } from "@/test-utils/render";
import { CostDisplayProvider } from "@/components/cost/CostDisplay";
import NewBillPage from "./page";
import SavedBillPage from "./[id]/page";

/** W-3584 B and C: a scan that lands in a line of a supplier bill, on New bill and on a saved draft. */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams("tab=inventory"),
}));
let mockCosts: string | undefined; // the Costs menu; undefined: as without the setting
jest.mock("@/lib/tenant-features", () => {
  const actual = jest.requireActual("@/lib/tenant-features");
  return {
    ...actual,
    useTenantFeatures: () =>
      mockCosts
        ? { data: { modes: { "pricing.costDisplay": mockCosts } } }
        : actual.useTenantFeatures(),
  };
});
/** The page as in the dashboard: the figures can be hidden. */
const inDashboard = (page: React.ReactElement) =>
  mockCosts ? <CostDisplayProvider>{page}</CostDisplayProvider> : page;
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: (props: { isOpen: boolean; onCreated: (p: object) => void }) =>
    props.isOpen && <button onClick={() => props.onCreated(BAG)}>create Acme Bag</button>,
}));
/** The real button, for the scanner's keys, and beside it a press that ends as a camera scan does. */
let mockCamera = "";
jest.mock("@/components/BarcodeScannerButton", () => {
  const actual = jest.requireActual("@/components/BarcodeScannerButton");
  const Real = actual.BarcodeScannerButton;
  return {
    ...actual,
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

const product = (id: string, name: string, averageCost: string, unitsPerBox = 1) => ({
  id,
  name,
  unit: "piece",
  isActive: true,
  averageCost,
  unitsPerBox,
});
const COLA = product("cola", "Acme Cola", "8.25");
const BAG = product("bag", "Acme Bag", "2.5");
const CRATE = product("crate", "Acme Crate", "0.50", 24);
const mockProducts = [COLA, BAG, CRATE];
const mockLists: Record<string, object> = {};
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: ({ search = "" }: { search?: string }) => {
    const rows = mockProducts.filter((p) => p.name.toLowerCase().includes(search.toLowerCase()));
    return (mockLists[search] ??= { data: { data: rows }, isLoading: false }); // the same list each time
  },
}));
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useSuppliers: () => ({ data: [{ id: "s1", name: "Acme Supply" }] }),
  usePurchaseOrders: () => ({ data: { data: [] } }),
  usePurchaseOrder: () => ({ data: undefined }),
}));

const B = "733000000035"; // Acme Bag
const C = "733000000011"; // Acme Cola
const K = "733000000028"; // Acme Crate, the case
const NONE = "999000111222";
const FOUND: Record<string, object> = {
  [B]: BAG,
  [C]: COLA,
  [K]: { ...CRATE, scanMatch: { code: K, levels: ["BOX"] } },
  "733000000014": BAG, // a right check digit
  "10733000000059": BAG, // here too, but not in its last 12
  "17733000000014": CRATE, // here too, and in its last 12
  "0733000000014": BAG, // as the server finds a UPC sent with zeros before it
  "00733000000014": BAG,
  "4006381333931": BAG, // cut after its first digit, the rest is no barcode
  "4006381333900": COLA, // the same, the line's own
  "04006381333931": BAG, // as the server finds it with a zero before it
  "5733000000035": CRATE, // no right check digit, and in its last 12 is another product
  "33000000014": CRATE, // own code: with a 7 before it it is Acme Bag's
  "00AB-00012345": BAG,
  "1042": BAG,
  "CRATE-1": BAG,
};
let bill: { items: object[] } & Record<string, unknown>;
let answers: Array<() => void>;
let down: boolean;
let near: Record<string, object[]>;
const mockSend = jest.fn();
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    post: (url: string, body: unknown) => mockSend(url, body),
    patch: (url: string, body: unknown) => mockSend(url, body),
    put: (url: string, body: unknown) => mockSend(url, body),
    delete: jest.fn(),
  },
}));
const line = (id: string, p: typeof COLA | null, qty: number, unitCost: number, more = {}) => ({
  id,
  description: p?.name ?? "Delivery",
  productId: p?.id ?? null,
  qty,
  unitCost,
  ...more,
});
beforeEach(() => {
  window.localStorage.clear();
  answers = [];
  down = false;
  near = {};
  bill = {
    id: "bill-1",
    billNumber: "BILL-000001",
    supplierId: "s1",
    supplier: { id: "s1", name: "Acme Supply" },
    status: "DRAFT",
    billDate: "2026-12-01",
    dueDate: "2026-12-31",
    totalOwed: 40,
    totalPaid: 0,
    items: [],
    payments: [],
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
  };
  mockSend.mockReset().mockImplementation(async () => ({ data: { ...bill, id: "bill-1" } }));
  mockGet.mockReset().mockImplementation((url: string, o?: { params?: { scanCode?: string } }) => {
    if (url === "/vendor-bills/bill-1") return Promise.resolve({ data: bill });
    const code = /^\/products\/barcode\/(.+)$/.exec(url)?.[1];
    if (code)
      return new Promise((resolve, reject) =>
        answers.push(() =>
          FOUND[code] && !down
            ? resolve({ data: FOUND[code] })
            : reject({ response: { status: down ? 500 : 404 } }),
        ),
      );
    if (o?.params?.scanCode)
      return Promise.resolve({ data: { data: near[o.params.scanCode] ?? [] } });
    if (url === "/vendor-bills")
      return Promise.resolve({ data: { data: [], meta: { total: 0, page: 1, totalPages: 1 } } });
    return Promise.resolve({ data: [] });
  });
});
afterEach(() => jest.useRealTimers());

/** The box whose text is highlighted: as in a browser the next key goes over it. */
let marked: unknown;
beforeEach(() => {
  marked = undefined;
  jest.spyOn(HTMLInputElement.prototype, "select").mockImplementation(function (
    this: HTMLInputElement,
  ) {
    if (this.type === "number") marked = this; // the saved bill's product search highlights its own text
  });
});
afterEach(() => jest.restoreAllMocks());

const asked = () => mockGet.mock.calls.filter(([url]) => /\/products\/barcode\//.test(url)).length;
const numbers = () => screen.getAllByRole<HTMLInputElement>("spinbutton"); // qty, pack, cost a line
/** A line's boxes. The name is the first text box above its Qty. */
function boxes(n: number) {
  const [qty, pack, cost] = numbers().slice(n * 3);
  let at: HTMLElement = qty;
  while (!at.querySelector("input[type=text]")) at = at.parentElement!;
  return { name: at.querySelector<HTMLInputElement>("input[type=text]")!, qty, pack, cost };
}
type Box = keyof ReturnType<typeof boxes>;
const shown = () =>
  Array.from({ length: numbers().length / 3 }, (_, n) => {
    const { name, qty, pack, cost } = boxes(n);
    return `${name.value} | ${qty.value} | ${pack.value} | ${Number(cost.value) || ""}`;
  });
const set = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
/** `hidden`: a notice lies outside New bill's window. */
const press = (name: RegExp | string) =>
  fireEvent.click(screen.getByRole("button", { name, hidden: true }));

let clock = 0;
async function wait(ms: number) {
  clock += ms;
  await act(() => jest.advanceTimersByTimeAsync(ms));
}
function timed(event: Event, el: HTMLElement) {
  Object.defineProperty(event, "timeStamp", { value: clock });
  return fireEvent(el, event);
}
/** Text that arrives in a box: at its end, or over what is highlighted. A number box takes no letters, no second point. */
let dot = ""; // jsdom has no number "4.", a browser waits for the next digit
function put(el: HTMLInputElement, text: string) {
  const number = el.type === "number";
  if (number && text && !/[\d.-]/.test(text)) return;
  const before = marked === el ? "" : el.value;
  marked = undefined;
  if (number && text === ".") return void (dot = before.includes(".") ? "" : ".");
  const value = before + (number ? dot + text.replace(/[^\d.]/g, "") : text);
  dot = "";
  // Also a 4 typed over a 4: the browser tells it, the value is the same.
  timed(createEvent.input(el, { target: { value }, data: text, inputType: "insertText" }), el);
}
const focus = (el: HTMLElement) => document.activeElement !== el && act(() => el.focus());
async function type(el: HTMLInputElement, text: string, gap = 10) {
  focus(el);
  for (const key of text) {
    await wait(gap);
    if (timed(createEvent.keyDown(el, { key }), el)) put(el, key);
  }
}
/** As the key does in a browser: a point just typed goes first. */
function backspace(el: HTMLInputElement) {
  key(el, "Backspace");
  if (dot) return void (dot = "");
  if (marked === el) return put(el, "");
  const target = { value: el.value.slice(0, -1).replace(/\.$/, "") };
  if (/\.\d$/.test(el.value)) dot = ".";
  timed(createEvent.input(el, { target, inputType: "deleteContentBackward" }), el);
}
/** Types over what the box holds, as after a double click or Tab into it. */
async function typeOver(el: HTMLInputElement, text: string, gap = 150) {
  if (document.activeElement === el) (fireEvent.mouseDown(el), fireEvent.mouseUp(el));
  focus(el);
  marked = el;
  await type(el, text, gap);
}
const key = (el: HTMLElement, name: string) => timed(createEvent.keyDown(el, { key: name }), el);
/** As a browser: Tab leaves the box unless somebody stopped it. */
const tab = (el: HTMLElement) => key(el, "Tab") && act(() => el.blur());
async function reply(n = answers.length) {
  answers.splice(0, n).forEach((a) => a());
  await wait(0);
}
const ENDS = {
  Enter: async (el: HTMLInputElement, code: string) => {
    await type(el, code);
    key(el, "Enter");
  },
  Tab: async (el: HTMLInputElement, code: string) => {
    await type(el, code);
    tab(el);
  },
  "no end key": async (el: HTMLInputElement, code: string) => {
    await type(el, code);
    await wait(300);
  },
  "80 ms a key, no end key": async (el: HTMLInputElement, code: string) => {
    await type(el, code, 80);
    await wait(300);
  },
  "one piece, no end key": async (el: HTMLInputElement, code: string) => {
    focus(el);
    await wait(1_000);
    put(el, code);
    await wait(300);
  },
};
type End = keyof typeof ENDS;
const ends = Object.keys(ENDS) as End[];
async function scan(el: HTMLInputElement, code: string, end: End = "Enter") {
  await wait(1_000);
  await ENDS[end](el, code);
}
async function pick(n: number, name: string) {
  const el = boxes(n).name;
  if (document.activeElement === el)
    (fireEvent.mouseDown(el), fireEvent.mouseUp(el), fireEvent.click(el));
  focus(el);
  if (!screen.queryByRole("listbox")) (act(() => el.blur()), focus(el)); // a scan shut the list
  if (el.value) set(el, "");
  await act(() => jest.advanceTimersByTimeAsync(400));
  fireEvent.mouseDown(screen.getAllByRole("option", { name: new RegExp(name) })[0]);
  fireEvent.mouseUp(document.body); // a message waits while the mouse is down
  await wait(0);
}

const COLA_3 = "Acme Cola | 3 |  | 9.99";
const BAG_1 = "Acme Bag | 1 |  | 2.5";
const CRATE_1 = "Acme Crate | 1 | 24 | 12";
const EMPTY = " | 1 |  | ";

/** Opens the form with a line Cola 3 x 9.99, typed, and `more` lines. */
const pages = {
  "New bill": {
    save: "Create bill",
    async open(more: Array<[string, string]> = []) {
      renderWithProviders(inDashboard(<NewBillPage />));
      fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
      const dialog = await screen.findByRole("dialog", { name: /New supplier bill/ });
      set(within(dialog).getAllByRole("combobox")[0], "s1");
      set(within(dialog).getByLabelText("Due date"), "2026-12-30");
      jest.useFakeTimers();
      for (const [n, [name, qty]] of [["Acme Cola", "3"], ...more].entries()) {
        if (n) press("Add Item");
        if (name) await pick(n, name);
        set(boxes(n).qty, qty);
        if (name === "Acme Cola" && boxes(n).cost) set(boxes(n).cost, "9.99"); // hidden: 8.25 stays
      }
      act(() => (document.activeElement as HTMLElement)?.blur());
    },
  },
  "saved draft": {
    save: /save changes/i,
    async open(more: Array<[string, string]> = []) {
      const known = mockProducts;
      bill.items = [["Acme Cola", "3"], ...more]
        .filter(([name]) => name)
        .map(([name, qty], n) =>
          line(
            `i${n}`,
            known.find((p) => p.name === name)!,
            Number(qty),
            9.99,
          ),
        );
      renderWithProviders(inDashboard(<SavedBillPage />));
      fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
      jest.useFakeTimers();
      for (const [name, qty] of more) {
        if (name) continue;
        press("Add item");
        set(boxes(numbers().length / 3 - 1).qty, qty);
      }
    },
  },
};
const sent = () =>
  mockSend.mock.calls
    .filter(([url]) => /^\/vendor-bills(\/bill-1)?$/.test(url))
    .map(([, body]) =>
      body.items.map(
        (i: { productId?: string; description: string; qty: number; unitCost: number }) =>
          `${i.productId ?? i.description} ${i.qty} x ${i.unitCost}`,
      ),
    );
const removeLine = (n: number) => {
  let at: HTMLElement = boxes(n).cost;
  while (!at.querySelector(".lucide-trash-2, .lucide-trash2")) at = at.parentElement!;
  fireEvent.click(at.querySelector(".lucide-trash-2, .lucide-trash2")!.closest("button")!);
};

describe.each(Object.keys(pages) as Array<keyof typeof pages>)("%s", (name) => {
  const page = pages[name];
  const save = () => press(page.save);

  describe.each(["cost", "qty", "name"] as Box[])("a scan in the %s of a filled line", (box) => {
    it.each(ends)("%s: the line stays, the scan counts", async (end) => {
      await page.open();
      await scan(boxes(0)[box], B, end);
      await reply();
      act(() => boxes(0)[box].blur());
      expect(shown()).toEqual([COLA_3, BAG_1]);
      save();
      await wait(0);
      expect(sent()).toEqual([["cola 3 x 9.99", "bag 1 x 2.5"]]);
    });
  });

  it("the field shows its product again at once, and the next scan in it counts", async () => {
    await page.open();
    for (const code of [B, K, B]) {
      await scan(boxes(0).name, code);
      await reply();
      expect(shown()[0]).toBe(COLA_3);
    }
    expect(shown()).toEqual([COLA_3, "Acme Bag | 2 |  | 2.5", CRATE_1]);
  });

  it.each(["cost", "qty", "name"] as Box[])("its own code twice in its %s: 5", async (box) => {
    await page.open();
    await scan(boxes(0)[box], C);
    await scan(boxes(0)[box], C);
    await reply();
    await reply();
    act(() => boxes(0)[box].blur());
    expect(shown()).toEqual(["Acme Cola | 5 |  | 9.99"]);
  });

  it.each(["cost", "qty", "name"] as Box[])(
    "two quick scans in %s, answered late and in the wrong order: both count",
    async (box) => {
      await page.open();
      await type(boxes(0)[box], B);
      key(boxes(0)[box], "Enter");
      await wait(110);
      await type(boxes(0)[box], K);
      key(boxes(0)[box], "Enter");
      await wait(1_500);
      answers.reverse();
      await reply(1);
      await wait(500);
      await reply();
      await reply();
      act(() => boxes(0)[box].blur());
      expect(shown()).toEqual([COLA_3, BAG_1, CRATE_1]);
    },
  );

  it.each(["name", "cost"] as Box[])("Enter twice after one scan in %s: 1", async (box) => {
    await page.open();
    await scan(boxes(0)[box], B);
    key(boxes(0)[box], "Enter");
    await wait(400);
    key(boxes(0)[box], "Enter");
    await reply();
    await reply();
    expect(shown().slice(1)).toEqual([BAG_1]);
  });

  it("Enter 0.4 s after the last key: 1", async () => {
    await page.open();
    await type(boxes(0).cost, B);
    await wait(400);
    key(boxes(0).cost, "Enter");
    await reply();
    await reply();
    expect(shown()).toEqual([COLA_3, BAG_1]);
  });

  it("a cost typed by hand just before the scan stays, with its mark", async () => {
    await page.open([["", "1"]]);
    await type(boxes(1).cost, "4.50", 250);
    await scan(boxes(1).cost, B);
    await reply();
    await reply();
    expect(shown()).toEqual([COLA_3, "Acme Bag | 1 |  | 4.5"]);
    await pick(1, "Acme Crate");
    expect(shown()[1]).toBe("Acme Crate | 1 |  | 4.5");
  });

  it("a scan in an untouched cost leaves it untouched: a product picked then fills its cost", async () => {
    await page.open([["", "1"]]);
    await scan(boxes(1).cost, B);
    await reply();
    expect(shown()).toEqual([COLA_3, BAG_1]);
    await pick(1, "Acme Crate");
    expect(shown()[1]).toBe(CRATE_1);
  });

  it("a cost corrected while the answer is out is not written over", async () => {
    await page.open();
    await scan(boxes(0).cost, B);
    set(boxes(0).cost, "7.25");
    await reply();
    expect(shown()).toEqual(["Acme Cola | 3 |  | 7.25", BAG_1]);
  });

  it("letters and leading zeros of a code in a cost are read from the keys", async () => {
    await page.open();
    await scan(boxes(0).cost, "00AB-00012345");
    await reply();
    expect(shown()).toEqual([COLA_3, BAG_1]);
  });

  it("the scan box and then Qty, before the box has its answer: both count", async () => {
    await page.open();
    await scan(screen.getByPlaceholderText<HTMLInputElement>(/^Scan barcode/), C);
    await type(boxes(0).qty, C);
    key(boxes(0).qty, "Enter");
    await reply();
    await reply();
    expect(shown()).toEqual(["Acme Cola | 5 |  | 9.99"]);
  });

  describe("an empty line", () => {
    it.each(ends)("%s: takes the scan", async (end) => {
      await page.open([["", "1"]]);
      await scan(boxes(1).name, B, end);
      await reply();
      act(() => boxes(1).name.blur());
      expect(shown()).toEqual([COLA_3, BAG_1]);
    });

    it("two scans: the first takes it, the second is a line of its own", async () => {
      await page.open([["", "1"]]);
      await scan(boxes(1).name, B);
      await scan(boxes(1).name, K);
      await reply();
      await reply();
      expect(shown()).toEqual([COLA_3, BAG_1, CRATE_1]);
    });

    it("the same code twice: 2", async () => {
      await page.open([["", "1"]]);
      await scan(boxes(1).name, B);
      await scan(boxes(1).name, B);
      await reply();
      await reply();
      expect(shown()).toEqual([COLA_3, "Acme Bag | 2 |  | 2.5"]);
    });

    it("removed before the answer: the other lines stay, the scan is its own line", async () => {
      await page.open([
        ["", "1"],
        ["Acme Cola", "7"],
      ]);
      const empty = shown().indexOf(EMPTY);
      await scan(boxes(empty).name, B);
      removeLine(empty);
      await reply();
      expect(shown()).toEqual([COLA_3, "Acme Cola | 7 |  | 9.99", BAG_1]);
    });

    it("the same product picked by hand before the answer: 1", async () => {
      await page.open([["", "1"]]);
      await scan(boxes(1).name, B);
      await pick(1, "Acme Bag");
      await reply();
      expect(shown()).toEqual([COLA_3, BAG_1]);
    });

    it.each([
      ["isn't known", NONE, false],
      ["has no network", B, true],
    ])("R-5330, a scan that %s, Bag picked by hand, its own code: 2", async (_, code, off) => {
      await page.open([["", "1"]]);
      await scan(boxes(1).name, code);
      down = off;
      await reply();
      down = false;
      await pick(1, "Acme Bag");
      await scan(boxes(1).qty, B);
      await reply();
      save();
      await wait(0);
      expect(sent()).toEqual([["cola 3 x 9.99", "bag 2 x 2.5"]]);
    });

    it("R-5330, an unknown scan, Create product, its own code: 2", async () => {
      await page.open([["", "1"]]);
      await scan(boxes(1).name, NONE);
      await reply();
      press("Put it back");
      if (name === "New bill") {
        act(() => boxes(1).name.blur());
        focus(boxes(1).name); // its list
        await wait(400);
        fireEvent.mouseDown(screen.getByRole("button", { name: /^create "/i }));
        fireEvent.mouseUp(document.body);
      } else press("Create product from this line");
      press("create Acme Bag");
      await wait(0);
      await scan(boxes(1).qty, B);
      await reply();
      set(boxes(1).cost, "2.5");
      save();
      await wait(0);
      expect(sent()).toEqual([["cola 3 x 9.99", "bag 2 x 2.5"]]);
    });

    it("two scans of Bag, Bag picked by hand before the answers: 2", async () => {
      await page.open([["", "1"]]);
      await scan(boxes(1).name, B);
      await scan(boxes(1).name, B);
      await pick(1, "Acme Bag");
      await reply();
      await reply();
      expect(shown()[1]).toBe("Acme Bag | 2 |  | 2.5");
    });

    it("an unknown scan and one of Bag, Bag picked by hand before the answers: 1", async () => {
      await page.open([["", "1"]]);
      await scan(boxes(1).name, NONE);
      await scan(boxes(1).name, B);
      await pick(1, "Acme Bag");
      await reply();
      await reply();
      expect(shown()[1]).toBe(BAG_1);
    });

    it("another product picked by hand before the answer: both", async () => {
      await page.open([["", "1"]]);
      await scan(boxes(1).name, B);
      await pick(1, "Acme Crate");
      await reply();
      expect(shown()).toEqual([COLA_3, CRATE_1, BAG_1]);
    });

    it("typed over before the answer: the text stays, the scan is a line of its own", async () => {
      await page.open([["", "1"]]);
      await scan(boxes(1).name, B);
      set(boxes(1).name, "");
      key(boxes(1).name, "Backspace");
      await type(boxes(1).name, "Freight", 150);
      await reply();
      await wait(400);
      expect(shown()).toEqual([COLA_3, "Freight | 1 |  | ", BAG_1]);
    });
  });

  describe("no such code", () => {
    it.each(["cost", "name"] as Box[])("in %s: the line stays, one message", async (box) => {
      await page.open();
      focus(boxes(0)[box]);
      await scan(boxes(0)[box], NONE);
      await reply();
      expect(shown()).toEqual([COLA_3]);
      expect(screen.getAllByText(`Item not found: ${NONE}`)).toHaveLength(1);
      expect(screen.queryByText(/No product was picked/)).toBeNull();
    });

    it.each(["Tab", "no end key"] as End[])("%s in the name: named once", async (end) => {
      await page.open();
      await scan(boxes(0).name, NONE, end);
      await reply();
      tab(boxes(0).name);
      expect(shown()).toEqual([COLA_3]);
      expect(screen.getAllByText(`Item not found: ${NONE}`)).toHaveLength(1);
    });

    it("then a good one in the same name: it counts", async () => {
      await page.open();
      await scan(boxes(0).name, NONE);
      await reply();
      await scan(boxes(0).name, B);
      await reply();
      await reply();
      expect(shown()).toEqual([COLA_3, BAG_1]);
    });
  });

  it("no network: nothing changes, it says so; scanned again it counts once", async () => {
    await page.open();
    down = true;
    await scan(boxes(0).cost, B);
    await reply();
    expect(shown()).toEqual([COLA_3]);
    expect(screen.getByText(`${B}: Scan lookup failed — try again`)).toBeInTheDocument();
    down = false;
    await scan(boxes(0).cost, B);
    await reply();
    expect(shown()).toEqual([COLA_3, BAG_1]);
  });

  it("a longer saved code starts with it: the keys were a whole scan, so it counts without Enter", async () => {
    near["CRATE-1"] = [{ ...CRATE, sku: "CRATE-10" }];
    await page.open();
    await scan(boxes(0).name, "CRATE-1", "no end key");
    await reply();
    expect(shown()).toEqual([COLA_3, BAG_1]);
  });

  it("a short code with Enter in a filled line counts too", async () => {
    await page.open();
    await scan(boxes(0).name, "1042");
    await reply();
    expect(shown()).toEqual([COLA_3, BAG_1]);
  });

  it.each(["cost", "name"] as Box[])(
    "saved at once after a scan in %s: sent once, with it",
    async (box) => {
      await page.open();
      await type(boxes(0)[box], B);
      act(() => boxes(0)[box].blur());
      save();
      await wait(0);
      expect(sent()).toEqual([]);
      await reply();
      await wait(0);
      expect(sent()).toEqual([["cola 3 x 9.99", "bag 1 x 2.5"]]);
    },
  );

  it("saved by a tap that stays in the field: sent with it", async () => {
    await page.open();
    await type(boxes(0).cost, B);
    save();
    await reply();
    await wait(0);
    expect(sent()).toEqual([["cola 3 x 9.99", "bag 1 x 2.5"]]);
  });

  describe("the figures of a scanned line", () => {
    const DELETE = (el: HTMLInputElement) => {
      const target = { value: el.value.slice(0, -1) };
      timed(createEvent.input(el, { target, inputType: "deleteContentBackward" }), el);
    };

    describe.each(["Enter", "Tab", "no end key"] as End[])("%s", (end) => {
      it.each(["qty", "pack", "cost", "name"] as Box[])(
        "in %s: the line is itself again before the lookup answers",
        async (box) => {
          await page.open();
          await scan(boxes(0)[box], B, end);
          expect(answers).toHaveLength(1);
          expect(shown()).toEqual([COLA_3]);
        },
      );
    });

    it.each([
      ["found", B, false],
      ["not found", NONE, false],
      ["no network", B, true],
      ["no answer", "never", false],
    ])("whatever the lookup answers, the field is not written: %s", async (_, code, offline) => {
      await page.open();
      down = offline;
      await scan(boxes(0).qty, code === "never" ? B : code);
      await type(boxes(0).qty, "5", 150);
      if (code === "never") await wait(7_000);
      else await reply();
      expect(boxes(0).qty).toHaveValue(5);
    });

    it.each([
      ["qty", "5", "Acme Cola | 5 |  | 9.99"],
      ["cost", "13", "Acme Cola | 3 |  | 13"],
    ] as Array<[Box, string, string]>)(
      "R-5238, scan in %s, %s, scan before the first answer: the figure stays, both count",
      async (box, figure, line) => {
        await page.open();
        await scan(boxes(0)[box], B);
        await type(boxes(0)[box], figure, 150);
        await scan(boxes(0)[box], K);
        await reply();
        await reply();
        expect(shown()).toEqual([line, BAG_1, CRATE_1]);
      },
    );

    it("R-5239, scan, 5, to the cost and back, 7: 7", async () => {
      await page.open();
      const { qty, cost } = boxes(0);
      await scan(qty, B);
      await type(qty, "5", 150);
      tab(qty);
      await typeOver(cost, "13.75");
      tab(cost);
      await typeOver(qty, "7");
      await reply();
      await wait(400); // the product waits for the last key
      expect(shown()).toEqual(["Acme Cola | 7 |  | 13.75", BAG_1]);
    });

    it("R-5239, scan, 5, its own code: 6", async () => {
      await page.open();
      await scan(boxes(0).qty, B);
      await type(boxes(0).qty, "5", 150);
      await scan(boxes(0).qty, C);
      await reply();
      await reply();
      expect(shown()).toEqual(["Acme Cola | 6 |  | 9.99", BAG_1]);
    });

    it("R-5239, scan, 24, the 4 replaced with the mouse: 25", async () => {
      await page.open();
      const { qty } = boxes(0);
      await scan(qty, B);
      await type(qty, "24", 150);
      fireEvent.mouseDown(qty);
      fireEvent.mouseUp(qty);
      await wait(150);
      timed(createEvent.keyDown(qty, { key: "5" }), qty);
      const over = { target: { value: "25" }, data: "5", inputType: "insertText" };
      timed(createEvent.input(qty, over), qty);
      await reply();
      await wait(400); // the product waits for the last key
      expect(shown()).toEqual(["Acme Cola | 25 |  | 9.99", BAG_1]);
    });

    it("R-5239, scan, 5, a delete without a key, 2: 2", async () => {
      await page.open();
      const { qty } = boxes(0);
      await scan(qty, B);
      await type(qty, "5", 150);
      DELETE(qty);
      await type(qty, "2", 150);
      await reply();
      await wait(400); // the product waits for the last key
      expect(shown()).toEqual(["Acme Cola | 2 |  | 9.99", BAG_1]);
    });

    it.each([150, 200, 250])("R-5239, no end key, 24 begun %s ms later: 24", async (gap) => {
      await page.open();
      const { qty } = boxes(0);
      await wait(1_000);
      await type(qty, B);
      await wait(gap - 10);
      await type(qty, "2");
      await wait(140);
      await type(qty, "4");
      await reply();
      await wait(400); // the product waits for the last key
      expect(shown()).toEqual(["Acme Cola | 24 |  | 9.99", BAG_1]);
    });

    it("its own code while 24 is typed: 24, and one on its own line", async () => {
      await page.open();
      const { qty } = boxes(0);
      await scan(qty, C);
      await type(qty, "2", 150);
      await reply();
      await type(qty, "4", 150);
      await wait(400); // the product waits for the last key
      expect(shown().map((l) => l.split(" | ").slice(0, 2).join(" "))).toEqual([
        "Acme Cola 24",
        "Acme Cola 1",
      ]);
      expect(boxes(0).cost).toHaveValue(9.99);
    });

    it("a figure like a code: named, Put it back writes it", async () => {
      await page.open();
      await typeOver(boxes(0).cost, "12345678");
      await wait(400);
      expect(shown()).toEqual([COLA_3]);
      await reply();
      expect(screen.getByText("Item not found: 12345678")).toBeInTheDocument();
      press("Put it back");
      expect(shown()).toEqual(["Acme Cola | 3 |  | 12345678"]);
      expect(boxes(0).cost).toHaveFocus();
    });

    it("Put it back once its line has moved up: on that line", async () => {
      await page.open([["Acme Crate", "7"]]);
      const before = shown()[1].split(" | ").slice(0, 3).join(" | ");
      await scan(boxes(1).cost, NONE);
      await reply();
      removeLine(0);
      press("Put it back");
      expect(shown()).toHaveLength(1);
      expect(shown()[0]).toMatch(`${before} | `);
      expect(boxes(0).cost.value).toContain(NONE);
    });

    it("Put it back once its line is gone: the other lines stay", async () => {
      await page.open([["Acme Cola", "7"]]);
      await scan(boxes(0).cost, NONE);
      await reply();
      removeLine(0);
      press("Put it back");
      expect(shown()).toEqual(["Acme Cola | 7 |  | 9.99"]);
    });

    it.each(["qty", "name"] as Box[])("a code in %s cut by a pause counts", async (box) => {
      await page.open();
      await type(boxes(0)[box], B.slice(0, 7));
      await wait(200);
      await type(boxes(0)[box], B.slice(7));
      key(boxes(0)[box], "Enter");
      await reply();
      expect(shown()).toEqual([COLA_3, BAG_1]);
    });

    it.each([
      ["24", 88, 529, [B], 2],
      ["24", 94, 834, [B], 2],
      ["2473", 90, 500, [B], 2],
      ["24", 90, 500, [B], 80],
      ["24", 90, 500, [B.slice(0, 6), B.slice(6)], 2],
      ["24", 40, 500, [B], 2],
      ["2473", 30, 500, [B], 2],
      ["24", 40, 500, ["733000000014"], 2], // 24733000000014 has a right check digit too
    ])(
      "%s typed %s ms a key, a scan %s ms later (%j, %s ms a key): both stay",
      async (figure, gap, pause, cut, own) => {
        await page.open();
        const { qty } = boxes(0);
        await typeOver(qty, figure, gap);
        await wait(pause);
        await type(qty, cut[0], own);
        if (cut[1]) (await wait(200), await type(qty, cut[1], own));
        key(qty, "Enter");
        await reply();
        expect(shown()).toEqual([`Acme Cola | ${figure} |  | 9.99`, BAG_1]);
      },
    );

    it("24 typed 40 ms a key in the cost, a scan 500 ms later: both stay", async () => {
      await page.open();
      const { cost } = boxes(0);
      await typeOver(cost, "24", 40);
      await wait(500);
      await type(cost, B, 2);
      key(cost, "Enter");
      await reply();
      expect(shown()).toEqual(["Acme Cola | 3 |  | 24", BAG_1]);
    });

    it.each([
      ["qty", "00", 70, B, "1200 |  | 9.99"],
      ["qty", "00", 30, B, "1200 |  | 9.99"],
      ["cost", "50", 70, B, "3 |  | 1250"],
      ["qty", "0012", 70, "00AB-00012345", "120012 |  | 9.99"],
    ] as const)(
      "%s: 12, a rest, %s typed %s ms a key, a rest, a scan of %s: both stay",
      async (box, more, gap, code, line) => {
        await page.open();
        const el = boxes(0)[box];
        await typeOver(el, "12", gap);
        await wait(500);
        await type(el, more, gap);
        await wait(500);
        await type(el, code, 2);
        key(el, "Enter");
        await reply();
        expect(shown()).toEqual([`Acme Cola | ${line}`, BAG_1]);
      },
    );

    it("24, a rest, a carton's code whose scanner stopped after 2 digits: both stay", async () => {
      await page.open();
      const { qty } = boxes(0);
      await typeOver(qty, "24", 70);
      for (const part of ["10", "733000000059"]) {
        await wait(500);
        await type(qty, part, 2);
      }
      key(qty, "Enter");
      await reply();
      expect(shown()).toEqual(["Acme Cola | 24 |  | 9.99", BAG_1]);
    });

    it.each([
      ["17", 1], // 17733000000014 is a product
      ["24", 0], // 24733000000014 is none
    ])("%s, a rest, a whole code: named when both can be one carton's", async (figure, notices) => {
      await page.open();
      const { qty } = boxes(0);
      await type(qty, figure, 2);
      await wait(500);
      await type(qty, "733000000014", 2);
      key(qty, "Enter");
      await reply();
      await reply();
      const title = `Check line 1: ${figure}733000000014 may be one code.`;
      expect(screen.queryAllByText(title)).toHaveLength(notices);
    });

    it.each([
      ["", 110],
      ["", 140],
      ["56", 110],
      ["56", 140],
    ])("%s before one carton's code, %s ms a key, stopped after 2: named", async (figure, gap) => {
      await page.open();
      const { qty } = boxes(0);
      if (figure) (await typeOver(qty, figure), await wait(500));
      await type(qty, "17", gap);
      await wait(500);
      await type(qty, "733000000014", gap);
      key(qty, "Enter");
      await reply();
      await reply();
      screen.getByText("Check line 1: 17733000000014 may be one code.");
    });

    // R-5500: `figure` typed (or none), 0.5 s, `start` of the code, a stop, the rest of it.
    const UPC = "733000000014";
    const cutScan = async (
      el: HTMLInputElement,
      [figure, start, stop, rest, gap]: readonly [string, string, number, string, number],
      replies = 2,
    ) => {
      if (figure) (await typeOver(el, figure, 70), await wait(500));
      else (focus(el), (marked = el));
      await type(el, start, gap);
      await wait(stop);
      await type(el, rest, gap);
      key(el, "Enter");
      for (let n = 0; n < replies; n++) await reply();
    };
    const said = () => screen.queryAllByText(/^Check line/).map((t) => t.textContent);
    // Nothing else typed, a short stop: the digits go with the code. Zeros can be a person's too: a word.
    it.each([
      ["0", 150, UPC, 2, "Qty is 3, it was 0."],
      ["0", 290, UPC, 2, "Qty is 3, it was 0."],
      ["00", 150, UPC, 70, "Qty is 3, it was 00."],
      ["00", 500, UPC, 110, ""], // a slow scanner's keys are a code by themselves
      ["4", 150, "006381333931", 2, "Qty is 3, it was 4."],
    ] as const)(
      "a code cut after %s for %s ms (%s, %s ms a key): one code, the count stays (%s)",
      async (start, stop, rest, gap, words) => {
        await page.open();
        await cutScan(boxes(0).qty, ["", start, stop, rest, gap]);
        expect(shown()).toEqual([COLA_3, BAG_1]);
        expect(said()).toEqual(words ? [`Check line 1: ${start}${rest} may be one code.`] : []);
        if (words) screen.getByText(words);
        expect(screen.queryAllByText(/not found/)).toHaveLength(0);
      },
    );

    // R-5569: the code is on file without the digit in front of it, so the digit is a person's.
    it.each([
      ["qty", "3", "7", "33000000014", CRATE_1, "Qty is 7, it was 3."],
      ["cost", "3", "7", "33000000014", CRATE_1, "Cost is 7, it was 9.99."],
      ["qty", "24", "3", B, BAG_1, ""],
    ] as const)(
      "%s: %s on the bill, %s typed, own code %s 0.2 s later: both count",
      async (box, before, digit, code, added, words) => {
        await page.open();
        set(boxes(0).qty, before);
        await cutScan(boxes(0)[box], ["", digit, 200, code, 2]);
        const line = box === "qty" ? `${digit} |  | 9.99` : `${before} |  | ${digit}`;
        expect(shown()).toEqual([`Acme Cola | ${line}`, added]);
        expect(said()).toEqual(words ? [`Check line 1: ${digit}${code} may be one code.`] : []);
        if (words) screen.getByText(words);
        expect(screen.queryAllByText(/not found/)).toHaveLength(0);
      },
    );

    it.each([
      ["cost", "5", "4 |  | 5", "Qty is 4, it was 3."],
      ["qty", "12", "12 |  | 9.99", "Qty is 12, it was 3."],
    ] as const)(
      "%s: %s typed after the lookup started: no figure moves under it, named",
      async (box, figure, line, words) => {
        await page.open();
        const { qty } = boxes(0);
        await cutScan(qty, ["", "4", 150, "006381333931", 2], 0);
        await typeOver(boxes(0)[box], figure);
        await wait(400);
        await reply();
        await reply();
        expect(shown()).toEqual([`Acme Cola | ${line}`, BAG_1]);
        screen.getByText(words);
      },
    );

    // R-5594: scans that count during the lookup are no change by a person.
    it("its own code twice, slow lookups, the second one cut: 5, and the notice says so", async () => {
      await page.open();
      const { qty } = boxes(0);
      await scan(qty, C);
      await wait(800);
      await cutScan(qty, ["", "4", 150, "006381333900", 2], 0);
      await reply(1);
      await reply();
      await reply();
      expect(shown()).toEqual(["Acme Cola | 5 |  | 9.99"]);
      expect(said()).toEqual(["Check line 1: 4006381333900 may be one code."]);
      screen.getByText("Qty is 5, it was 4.");
    });

    // R-5609, R-5610: who changed the line decides, not what it holds.
    it.each([
      ["4", 350],
      ["45", 350],
      ["4", 2_500],
    ])(
      "%s typed while the lookup of a code cut after its 4 is out (%s ms more): it stays",
      async (figure, late) => {
        await page.open();
        const { qty, cost } = boxes(0);
        await cutScan(qty, ["", "4", 150, "006381333931", 2], 0);
        await wait(700);
        await typeOver(qty, "4");
        await wait(350);
        if (late > 350) (act(() => cost.focus()), await wait(late)); // and gone on to the cost
        await reply();
        await reply();
        if (figure === "45") await type(qty, "5");
        await wait(400);
        expect(shown()).toEqual([`Acme Cola | ${figure} |  | 9.99`, BAG_1]);
        expect(said()).toEqual(["Check line 1: 4006381333931 may be one code."]);
        screen.getByText("Qty is 4, it was 3.");
      },
    );

    it("its own code, slow, then a cut one on file nowhere: the notice counts the first", async () => {
      await page.open();
      const { qty } = boxes(0);
      set(qty, "5");
      await scan(qty, C);
      await wait(800);
      await cutScan(qty, ["", "4", 150, "006381333979", 2], 0);
      await reply(1);
      await reply();
      await reply();
      expect(shown()).toEqual(["Acme Cola | 5 |  | 9.99"]);
      screen.getByText("Qty is 5, it was 6.");
    });

    it("its own code cut after a 4: 4, and no word, for the figure is the same", async () => {
      await page.open();
      await cutScan(boxes(0).qty, ["", "4", 150, "006381333900", 2]);
      expect(shown()).toEqual(["Acme Cola | 4 |  | 9.99"]);
      expect(said()).toEqual([]);
    });

    // R-5630: the notice counts this scan too, else 5 and 5 look like no change.
    it.each([
      ["5", "6"],
      ["3", "4"],
    ])(
      "Qty %s, its own code cut after a 4, a cost typed meanwhile: it was %s",
      async (start, was) => {
        await page.open();
        const { qty, cost } = boxes(0);
        set(qty, start);
        await cutScan(qty, ["", "4", 150, "006381333900", 2], 0);
        await wait(700);
        await typeOver(cost, "8");
        await wait(400);
        await reply();
        await reply();
        expect(shown()).toEqual(["Acme Cola | 5 |  | 8"]);
        expect(said()).toEqual(["Check line 1: 4006381333900 may be one code."]);
        screen.getByText(`Qty is 5, it was ${was}.`);
      },
    );

    it("its own code cut after a 4 twice, both lookups out: both count, no digit stays", async () => {
      await page.open();
      const { qty } = boxes(0);
      await cutScan(qty, ["", "4", 150, "006381333900", 2], 0);
      await wait(800);
      await cutScan(qty, ["", "4", 150, "006381333900", 2], 0);
      for (let i = 0; i < 4; i++) await reply();
      expect(shown()).toEqual(["Acme Cola | 5 |  | 9.99"]);
    });

    it("a cut code and a whole one after it, slow lookups: the digit goes", async () => {
      await page.open();
      const { qty } = boxes(0);
      await cutScan(qty, ["", "4", 150, "006381333931", 2], 0);
      await wait(800);
      await type(qty, B, 2);
      key(qty, "Enter");
      await reply();
      await reply();
      expect(shown()).toEqual([COLA_3, "Acme Bag | 2 |  | 2.5"]);
      screen.getByText("Qty is 3, it was 4.");
    });

    it.each([
      ["the lookup fails", "006381333931", true],
      ["on file nowhere", "006381333979", false],
    ])("a digit before a cut code, %s: it stays, named", async (_, rest, failed) => {
      await page.open();
      down = failed;
      await cutScan(boxes(0).qty, ["", "4", 150, rest, 2]);
      expect(shown()).toEqual(["Acme Cola | 4 |  | 9.99"]);
      expect(said()).toEqual([`Check line 1: 4${rest} may be one code.`]);
      screen.getByText("Qty is 4, it was 3.");
    });

    it("the line above is removed during the lookup: the notice has the line's new number", async () => {
      await page.open([["Acme Crate", "3"]]);
      await cutScan(boxes(1).qty, ["", "4", 150, "006381333931", 2], 0);
      removeLine(0);
      await reply();
      await reply();
      expect(shown()[0]).toMatch(/^Acme Crate \| 3 /);
      expect(said()).toEqual(["Check line 1: 4006381333931 may be one code."]);
    });

    // The same keys as a person's figure: it stays, with a word.
    it.each([
      ["qty", "", "0", 500, UPC, 2, "Qty is 0, it was 3."],
      ["qty", "24", "0", 150, UPC, 2, "Qty is 240, it was 24."],
      ["qty", "24", "0", 500, UPC, 2, "Qty is 240, it was 24."],
      ["qty", "24", "00", 500, UPC, 2, "Qty is 2400, it was 24."],
      ["qty", "24", "00", 500, UPC, 70, "Qty is 2400, it was 24."],
      ["qty", "", "00", 500, UPC, 70, "Qty is 00, it was 3."],
      ["cost", "24", "0", 900, UPC, 2, "Cost is 240, it was 24."],
      ["qty", "24", "4", 150, "006381333931", 2, "Qty is 244, it was 24."],
      ["qty", "", "5", 150, B, 2, "Qty is 5, it was 3."],
    ] as const)(
      "%s: %s, then %s of a code, a stop of %s ms (%s, %s ms a key): it stays, named",
      async (box, figure, start, stop, rest, gap, words) => {
        await page.open();
        await cutScan(boxes(0)[box], [figure, start, stop, rest, gap]);
        const [qty, cost] = box === "qty" ? [figure + start, 9.99] : [3, Number(figure + start)];
        const bag = rest in FOUND ? [BAG_1] : []; // the end of a cut code can be no product
        expect(shown()).toEqual([`Acme Cola | ${qty} |  | ${cost}`, ...bag]);
        expect(said()).toEqual([`Check line 1: ${start}${rest} may be one code.`]);
        screen.getByText(words);
      },
    );

    // R-5570: blank is no 0. Blank stops Save, 0 is a free product.
    it.each([
      [500, "0", "Cost is 0, it was empty."],
      [250, "", "Cost is empty, it was 0."],
    ] as const)("a blank cost, 0, a scan %s ms later: '%s', named", async (stop, cost, words) => {
      await page.open();
      set(boxes(0).cost, "");
      await cutScan(boxes(0).cost, ["", "0", stop, UPC, 2]);
      expect(boxes(0).cost.value).toBe(cost);
      expect(shown()).toEqual(["Acme Cola | 3 |  | ", BAG_1]);
      expect(said()).toEqual([`Check line 1: 0${UPC} may be one code.`]);
      screen.getByText(words);
    });

    it.each([
      ["qty", "10", 350, 250, "10 |  | 9.99", "Qty is 10, it was 1."],
      ["qty", "120", 450, 250, "120 |  | 9.99", "Qty is 120, it was 12."],
      ["cost", "0", 150, 250, "3 |  | 9.99", "Cost is 9.99, it was 0."],
    ] as const)(
      "%s: %s typed %s ms a key, a clean scan %s ms later: never changed without a word",
      async (box, figure, gap, pause, line, words) => {
        await page.open();
        const el = boxes(0)[box];
        await typeOver(el, figure, gap);
        await wait(pause - 2);
        await type(el, UPC, 2);
        key(el, "Enter");
        await reply();
        expect(shown()).toEqual([`Acme Cola | ${line}`, BAG_1]);
        screen.getByText(words);
      },
    );

    const EAN = "4006381333931";
    describe.each([120, 400, 900])("a clean scan %s ms after", (pause) => {
      it.each([
        ...["5", "10", "50", "100", "120", "200", "240", "1200"].map((n) => ["qty", n, 150, UPC]),
        ...["10", "50", "100"].map((n) => ["qty", n, 150, EAN]),
        ["qty", "240", 40, UPC],
        ["cost", "2.50", 350, UPC],
      ] as Array<[Box, string, number, string]>)(
        "%s: %s typed %s ms a key (%s): it stays, no word",
        async (box, figure, gap, code) => {
          if (pause < 300 && gap < 50) return; // quicker than a hand
          await page.open();
          const el = boxes(0)[box];
          await typeOver(el, figure, gap);
          await wait(pause - 2);
          await type(el, code, 2);
          key(el, "Enter");
          await reply();
          await reply();
          const line = box === "qty" ? `${figure} |  | 9.99` : `3 |  | ${Number(figure)}`;
          expect(shown()).toEqual([`Acme Cola | ${line}`, BAG_1]);
          expect(said()).toEqual([]);
        },
      );
    });

    it("0 typed, a clean scan 1.2 s later: it stays, no word", async () => {
      await page.open();
      const { qty } = boxes(0);
      await typeOver(qty, "0", 70);
      await wait(1_200);
      await type(qty, UPC, 2);
      key(qty, "Enter");
      await reply();
      expect(shown()).toEqual(["Acme Cola | 0 |  | 9.99", BAG_1]);
      expect(said()).toEqual([]);
    });

    it("a carton's code whose scanner stopped after 2 digits is one code", async () => {
      await page.open();
      const { qty } = boxes(0);
      await type(qty, "10", 2);
      await wait(700);
      await type(qty, "733000000059", 2);
      key(qty, "Enter");
      await reply();
      expect(shown()).toEqual([COLA_3, BAG_1]);
    });

    it("the end of a code whose scanner stopped is no figure: it goes with the next scan", async () => {
      await page.open();
      const { qty } = boxes(0);
      await type(qty, "733000000", 2);
      await wait(500);
      await type(qty, "135", 2);
      await wait(800);
      await type(qty, B, 2);
      key(qty, "Enter");
      await reply();
      expect(shown()[0]).toBe(COLA_3);
    });

    it("a slow scanner, 140 ms a key, counts", async () => {
      await page.open();
      await typeOver(boxes(0).qty, B, 140);
      key(boxes(0).qty, "Enter");
      await reply();
      expect(shown()).toEqual([COLA_3, BAG_1]);
    });

    it("the product goes on an empty line while a cut scan is in its cost: no digit is left", async () => {
      await page.open([["", "1"]]);
      await scan(boxes(1).cost, B);
      await type(boxes(1).cost, K.slice(0, 7));
      await reply();
      await wait(100);
      await type(boxes(1).cost, K.slice(7));
      key(boxes(1).cost, "Enter");
      await reply();
      await wait(400); // the product waits for the last key
      expect(shown()).toEqual([COLA_3, BAG_1, CRATE_1]);
    });
  });

  describe("found in the reviews of W-3302", () => {
    it("scan, tap the same product in the list, scan again: 2", async () => {
      await page.open([["", "1"]]);
      await scan(boxes(1).name, B);
      await pick(1, "Acme Bag");
      await reply();
      await scan(boxes(1).name, B);
      await reply();
      expect(shown()).toEqual([COLA_3, "Acme Bag | 2 |  | 2.5"]);
    });

    it("a lookup that never answers holds the next scan 6 seconds, and Save sends that one", async () => {
      await page.open();
      await scan(boxes(0).cost, NONE);
      answers = [];
      await scan(boxes(0).qty, B);
      await reply();
      expect(shown()).toHaveLength(1);
      await wait(6_000);
      expect(shown()[1]).toBe(BAG_1);
    });

    it("Freight, Enter, then Qty: the list stays shut and nothing is said", async () => {
      await page.open([["", "1"]]);
      await type(boxes(1).name, "Freight", 150);
      await wait(200); // a hand's Enter
      key(boxes(1).name, "Enter");
      tab(boxes(1).name);
      focus(boxes(1).qty);
      await wait(400);
      await reply();
      await reply();
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(screen.queryByText(/Item not found|Not on the bill/)).toBeNull();
    });
  });

  describe("a person typing", () => {
    it.each(["9.99", "1234.56", "-12.5", "1234567"])(
      "%s in a cost is never asked",
      async (cost) => {
        await page.open();
        set(boxes(0).cost, "");
        await type(boxes(0).cost, cost, cost === "1234567" ? 150 : 60);
        key(boxes(0).cost, "Enter");
        await wait(500);
        tab(boxes(0).cost);
        expect(asked()).toBe(0);
      },
    );

    it.each([
      ["01234", "5"],
      ["Freight", " in"],
      ["Pallet 2", " of 4"],
    ])("%s, Enter, then %s: whole", async (text, more) => {
      await page.open([["", "1"]]);
      await type(boxes(1).name, text, 150);
      await wait(200); // a hand's Enter; the line's own scan button reads one within 150 ms
      key(boxes(1).name, "Enter");
      await wait(400);
      await reply();
      await reply();
      await type(boxes(1).name, more, 150);
      expect(boxes(1).name).toHaveValue(text + more);
      expect(shown()).toHaveLength(2);
      expect(screen.queryByText(/Item not found/)).toBeNull();
    });

    it("W-3302, a phone's keyboard, which sends the word so far with every key: never asked", async () => {
      await page.open([["", "1"]]);
      const el = boxes(1).name;
      focus(el);
      for (const value of ["B", "B1", "B12", "B123", "B1234", "B12345"]) {
        await wait(60);
        const input = { target: { value }, data: value, isComposing: true };
        timed(createEvent.input(el, input), el);
      }
      await wait(500);
      expect(asked()).toBe(0);
      expect(el).toHaveValue("B12345");
    });

    const TWO = ["12.50", "13.75"];
    it.each([
      ["cost", TWO, "Tab", "cola 3 x 13.75"],
      ["cost", TWO, "Enter", "cola 3 x 13.75"],
      ["cost", TWO, "Save at once", "cola 3 x 13.75"],
      ["cost", TWO, "Tab between", "cola 3 x 13.75"],
      ["cost", ["1234.56", "1234.56"], "Tab", "cola 3 x 1234.56"],
      ["qty", ["1200", "1300", "1400"], "Tab", "cola 1400 x 9.99"],
    ] as Array<[Box, string[], string, string]>)(
      "%s typed over, %j, %s: never asked, sent at the first press",
      async (box, figures, end, line) => {
        await page.open();
        for (const figure of figures) {
          await typeOver(boxes(0)[box], figure);
          if (end === "Tab between") tab(boxes(0)[box]);
        }
        if (end === "Enter") key(boxes(0)[box], "Enter");
        if (end === "Tab") tab(boxes(0)[box]);
        save();
        await wait(0);
        expect(sent()).toEqual([[line]]);
        await wait(500);
        await reply();
        expect(asked()).toBe(0);
        const said = /Item not found|Not on the bill|isn't saved|without this/;
        expect(screen.queryByText(said)).toBeNull();
      },
    );

    it.each(["Tab", "Enter"])("a cost left with %s and typed on: never asked", async (end) => {
      await page.open();
      set(boxes(0).cost, "");
      await type(boxes(0).cost, "1234", 150);
      if (end === "Tab") tab(boxes(0).cost);
      else key(boxes(0).cost, "Enter");
      await type(boxes(0).cost, "5678", 150);
      tab(boxes(0).cost);
      await wait(500);
      expect(asked()).toBe(0);
    });

    it("a cost pasted over another: never asked", async () => {
      await page.open();
      const { cost } = boxes(0);
      focus(cost);
      for (const value of ["1234.56", "1300.75"]) {
        await wait(1_000);
        timed(createEvent.input(cost, { target: { value }, data: value }), cost);
      }
      tab(cost);
      await wait(500);
      expect(asked()).toBe(0);
      expect(cost).toHaveValue(1300.75);
    });

    it.each(["cost", "qty", "name"] as Box[])(
      "R-5200, two scans that end with Tab in %s: the cursor stays, both count",
      async (box) => {
        await page.open();
        await scan(boxes(0)[box], B, "Tab");
        expect(boxes(0)[box]).toHaveFocus();
        await scan(boxes(0)[box], C, "Tab");
        await reply();
        await reply();
        tab(boxes(0)[box]);
        expect(boxes(0)[box]).not.toHaveFocus();
        expect(shown()).toEqual(["Acme Cola | 4 |  | 9.99", BAG_1]);
      },
    );

    it("a name with digits typed by hand, then Tab: on to the next field", async () => {
      await page.open([["", "1"]]);
      await type(boxes(1).name, "Cup12345", 150);
      tab(boxes(1).name);
      expect(boxes(1).name).not.toHaveFocus();
    });

    it("a line's name typed over: never asks for both names in one", async () => {
      await page.open([["", "1"]]);
      await typeOver(boxes(1).name, "Cup12");
      await typeOver(boxes(1).name, "Cup16");
      expect(boxes(1).name).toHaveValue("Cup16");
      tab(boxes(1).name);
      await wait(500);
      expect(asked()).toBe(0);
    });

    it.each(["cost", "qty"] as Box[])(
      "a scan over a selected %s: put back, it counts",
      async (box) => {
        await page.open();
        await typeOver(boxes(0)[box], "12", 150);
        await wait(1_000);
        await typeOver(boxes(0)[box], B, 10);
        key(boxes(0)[box], "Enter");
        await reply();
        expect(shown()).toEqual([
          box === "qty" ? "Acme Cola | 12 |  | 9.99" : "Acme Cola | 3 |  | 12",
          BAG_1,
        ]);
      },
    );

    it.each([
      ["qty", "5", "Enter", "Acme Cola | 5 |  | 9.99"],
      ["qty", "24", "Tab", "Acme Cola | 24 |  | 9.99"],
      ["cost", "13.75", "Enter", "Acme Cola | 3 |  | 13.75"],
      ["cost", "1,234.50", "Enter", "Acme Cola | 3 |  | 1234.5"],
      ["pack", "24", "Enter", "Acme Cola | 3 | 24 | 9.99"],
      ["qty", " ", "Enter", COLA_3],
      ["qty", "x", "Enter", COLA_3],
    ] as Array<[Box, string, End, string]>)(
      "a scan in %s, then %s typed before the answer to its %s: the figure stays, the code goes",
      async (box, figure, end, line) => {
        await page.open();
        await scan(boxes(0)[box], B, end);
        await type(boxes(0)[box], figure, 150);
        await reply();
        await wait(400);
        expect(shown()).toEqual([line, BAG_1]);
        save();
        await wait(0);
        expect(sent()[0]).toHaveLength(2);
        const [, qty, pack, cost] = line.split(" | ").map(Number);
        expect(mockSend.mock.calls.find(([, body]) => body?.items)![1].items[0]).toMatchObject({
          qty,
          unitCost: cost,
          ...(pack ? { packSize: pack } : {}), // a number: the server takes no text
        });
      },
    );

    it.each([
      ["qty", "24", "5", "between two keys", "Acme Cola | 25 |  | 9.99"],
      ["qty", "24", "5", "at the end", "Acme Cola | 25 |  | 9.99"],
      ["qty", "2", "5", "at the end", "Acme Cola | 5 |  | 9.99"],
      ["cost", "13.7", "85", "between two keys", "Acme Cola | 3 |  | 13.85"],
      ["cost", "13.7", "85", "at the end", "Acme Cola | 3 |  | 13.85"],
      ["pack", "24", "5", "at the end", "Acme Cola | 3 | 25 | 9.99"],
    ] as Array<[Box, string, string, string, string]>)(
      "R-5216, a scan in %s, then %s, Backspace, %s, the answer %s: nothing typed is lost",
      async (box, first, rest, answer, line) => {
        await page.open();
        await scan(boxes(0)[box], B);
        await type(boxes(0)[box], first, 150);
        backspace(boxes(0)[box]);
        if (answer === "between two keys") await reply();
        await type(boxes(0)[box], rest, 150);
        await reply();
        await wait(400);
        expect(shown()).toEqual([line, BAG_1]);
      },
    );

    it.each([
      ["9.99", "13.", "75", "Acme Cola | 3 |  | 13.75"],
      ["", "13.", "75", "Acme Cola | 3 |  | 13.75"],
      ["9.99", "13.0", "5", "Acme Cola | 3 |  | 13.05"],
      ["9.99", "13.", "", "Acme Cola | 3 |  | 13"],
      ["9.99", "-", "", "Acme Cola | 3 |  | "], // over the highlighted 9.99
    ])("R-5216, a scan in a cost of %j, the answer after %s, then %j", async (...given) => {
      const [before, first, rest, line] = given;
      await page.open();
      const { cost } = boxes(0);
      set(cost, before);
      await scan(cost, B);
      await type(cost, first, 150);
      await reply();
      await wait(2_000);
      await type(cost, rest, 150);
      await wait(400);
      if (!rest) act(() => cost.blur());
      await wait(100);
      expect(shown()).toEqual([line, BAG_1]);
    });

    it.each(["qty", "pack", "cost"] as Box[])(
      "R-5216, a scan in %s: what is put back is selected, so the count typed next goes over it",
      async (box) => {
        await page.open();
        await scan(boxes(0)[box], B);
        expect(marked).toBe(boxes(0)[box]);
        await type(boxes(0)[box], "24", 150);
        await reply();
        await wait(400);
        expect(marked).toBeUndefined(); // the next key goes on behind 24
      },
    );

    it("another product picked from the list still changes the line", async () => {
      await page.open();
      await pick(0, "Acme Bag");
      expect(shown()[0]).toBe("Acme Bag | 3 |  | 9.99");
    });
  });
});

describe("saved draft, old lines", () => {
  // On New bill Escape closes the window when no list is open, as from any other field.
  it("Escape before the answer: the scan has left the field, so it counts", async () => {
    await pages["saved draft"].open([["", "1"]]);
    await scan(boxes(1).name, B);
    key(boxes(1).name, "Escape");
    await reply();
    expect(shown()).toEqual([COLA_3, BAG_1]);
  });

  it("lines without a product or a case size: a scan beside them changes nothing on them", async () => {
    bill.items = [line("i1", null, 2, 15), line("i2", COLA, 3, 9.99, { packSize: null })];
    renderWithProviders(inDashboard(<SavedBillPage />));
    fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
    jest.useFakeTimers();
    await scan(boxes(0).cost, B);
    await scan(boxes(1).qty, B);
    await reply();
    await reply();
    press(/save changes/i);
    await wait(0);
    expect(sent()).toEqual([["Delivery 2 x 15", "cola 3 x 9.99", "bag 2 x 2.5"]]);
  });

  it("a name typed and Enter still changes the product", async () => {
    await pages["saved draft"].open();
    set(boxes(0).name, "");
    await type(boxes(0).name, "bag", 150);
    await wait(400);
    key(boxes(0).name, "Enter");
    await reply();
    await reply();
    expect(shown()).toEqual(["Acme Bag | 3 |  | 9.99"]);
  });
});

describe("New bill, its one empty line", () => {
  async function open() {
    await pages["New bill"].open([["", "1"]]);
    removeLine(0);
    expect(shown()).toEqual([EMPTY]);
  }

  it.each(["cost", "qty", "name"] as Box[])("W-3302, a scan in its %s takes it", async (box) => {
    await open();
    await scan(boxes(0)[box], B);
    await reply();
    expect(shown()).toEqual([BAG_1]);
  });

  it("W-3302, a count and a cost already typed stay", async () => {
    await open();
    set(boxes(0).qty, "4");
    await type(boxes(0).cost, "4.50", 250);
    await scan(boxes(0).cost, B);
    await reply();
    await reply();
    expect(shown()).toEqual(["Acme Bag | 4 |  | 4.5"]);
  });
});

/** The scanner stops for 0.8 s inside a code: its last digits look like a typed cost. */
describe.each(Object.keys(pages) as Array<keyof typeof pages>)("%s, nobody is asked", (name) => {
  const page = pages[name];
  const goes = (el: HTMLElement) => key(el, "Enter"); // false: somebody holds Enter
  const quiet = () => expect(screen.queryByText(/two parts|Check /)).toBeNull();

  it.each([[B], ["Freight 12302026"], ["Invoice 10023456", " pallet"]])(
    "R-5329, %s typed by hand in a product field: no notice, Enter goes",
    async (text, more = "") => {
      await page.open([["", "1"]]);
      const field = boxes(1).name;
      focus(field);
      await type(field, text, 200);
      await wait(1_000);
      await type(field, more, 200);
      await wait(400);
      quiet();
      act(() => field.blur());
      focus(field);
      let reached = false;
      const on = (e: KeyboardEvent) => void (reached ||= e.key === "Enter");
      field.addEventListener("keydown", on);
      goes(field);
      expect(reached).toBe(true);
      quiet();
      expect([shown()[1], asked()]).toEqual([`${text}${more} | 1 |  | `, 0]);
    },
  );

  it.each([
    [500, 250],
    [700, 600],
    [1000, 1200],
    [1400, 1200],
  ])("R-5329, no end key, 24 begun after %s ms, answer after %s: Enter goes", async (gap, late) => {
    await page.open();
    const { qty } = boxes(0);
    await type(qty, B);
    const typed = async () => {
      await wait(gap);
      await type(qty, "2", 0);
      await type(qty, "4", 180);
      await wait(180);
    };
    if (late < gap) {
      await wait(late);
      await reply();
      gap -= late;
      await typed();
    } else {
      await typed();
    }
    expect(goes(qty)).toBe(true);
    quiet();
    await reply();
    await wait(400);
    quiet();
    expect(shown()).toEqual(["Acme Cola | 24 |  | 9.99", BAG_1]);
  });

  it.each(["qty", "cost"] as Box[])(
    "12 digits of a scan that stopped for 1.5 s stand in %s: named, Enter goes",
    async (box) => {
      await page.open();
      const el = boxes(0)[box];
      await typeOver(el, B.slice(0, 7), 70);
      await wait(1_500);
      await type(el, B.slice(7), 70);
      await wait(400);
      expect(
        screen.getAllByText(`Check line 1: ${B} looks like a barcode.`).length,
      ).toBeGreaterThan(0);
      expect(goes(el)).toBe(true);
      expect(el.value).toBe(B);
    },
  );
});

describe.each(Object.keys(pages) as Array<keyof typeof pages>)("%s, the scan box", (name) => {
  const box = () => screen.getByRole("textbox", { name: /scan/i });
  function scanInBox(code: string) {
    set(box(), code);
    key(box(), "Enter");
  }

  it("a scan while the bill is being saved isn't shown as added", async () => {
    await pages[name].open();
    mockSend.mockImplementation(() => new Promise(() => {}));
    press(pages[name].save);
    await wait(0);
    expect(sent()).toHaveLength(1);
    scanInBox(B);
    scanInBox(B);
    await reply();
    expect([shown(), asked()]).toEqual([[COLA_3], 0]);
    expect(screen.getByText("Saving, scan again in a moment")).toBeInTheDocument();
  });

  it("a count that was cleared: one scan is 1, two are 2", async () => {
    await pages[name].open();
    set(boxes(0).qty, "");
    scanInBox(C);
    await reply();
    expect(shown()).toEqual(["Acme Cola | 1 |  | 9.99"]);
    scanInBox(C);
    await reply();
    expect(shown()).toEqual(["Acme Cola | 2 |  | 9.99"]);
  });
});

describe.each(Object.keys(pages) as Array<keyof typeof pages>)("%s, costs hidden", (name) => {
  afterEach(() => (mockCosts = undefined));
  describe.each([
    ["by the eye", "shown"],
    ["by the Costs menu", "hidden"],
  ])("%s", (_, mode) => {
    it.each([
      ["12.5", "bag 2 x 12.5"],
      ["", "bag 2 x 2.5"],
    ])("cost '%s' typed on an empty line, two scans in it: both count", async (typed, bag) => {
      mockCosts = mode;
      await pages[name].open();
      if (mode === "shown") press("Hide cost");
      press(/^add item$/i);
      const cost = numbers().at(-1)!;
      focus(cost);
      if (typed) await type(cost, typed, 150);
      for (const _scan of [1, 2]) {
        expect(document.activeElement).toBe(cost);
        await scan(cost, B);
        await reply();
      }
      expect(document.activeElement).toBe(cost);
      act(() => cost.blur());
      await wait(0); // the cursor lands first
      expect(cost).not.toBeInTheDocument(); // out of the field it hides as before
      press(pages[name].save);
      await wait(0);
      const cola = name === "New bill" && mode === "hidden" ? "8.25" : "9.99";
      expect(sent()).toEqual([[`cola 3 x ${cola}`, bag]]);
    });
  });
});

describe.each(Object.keys(pages) as Array<keyof typeof pages>)("%s, a hidden cost", (name) => {
  afterEach(() => (mockCosts = undefined));
  it("Put it back once its field has closed: the figure is written, and stays hidden", async () => {
    mockCosts = "shown";
    await pages[name].open();
    press("Hide cost");
    press(/^add item$/i);
    const cost = numbers().at(-1)!;
    await type(cost, "12.5", 150);
    await typeOver(cost, "12345678");
    await wait(400);
    await reply();
    act(() => cost.blur());
    await wait(0); // the cursor lands first
    expect(cost).not.toBeInTheDocument();
    press("Put it back");
    await wait(0);
    press("Show cost");
    expect(numbers().at(-1)!.value).toBe("12345678");
  });
});

describe.each(Object.keys(pages) as Array<keyof typeof pages>)("%s, a hidden cost", (name) => {
  afterEach(() => (mockCosts = undefined));
  it("a notice on it names the box, not the figures", async () => {
    mockCosts = "shown";
    await pages[name].open();
    press("Hide cost");
    press(/^add item$/i);
    const cost = numbers().at(-1)!;
    await typeOver(cost, "24");
    await wait(500);
    await type(cost, "0", 2);
    await wait(500);
    await type(cost, "733000000014", 2);
    key(cost, "Enter");
    await reply();
    screen.getByText("Check line 2: 0733000000014 may be one code.");
    screen.getByText("Cost has changed.");
    expect(screen.queryByText(/240/)).toBeNull();
  });
});

describe("New bill, a line at the supplier's last price (W-3053)", () => {
  it("a doubtful digit in its cost box: the notice names no cost the box did not show", async () => {
    const answer = mockGet.getMockImplementation()!;
    const row = { productId: COLA.id, packSize: null, unitCost: 8.25, billedOn: "2026-12-03" };
    mockGet.mockImplementation((url: string, o?: object) =>
      url === "/vendor-bills/last-prices"
        ? Promise.resolve({ data: [row] })
        : url === "/products"
          ? Promise.resolve({ data: { data: [COLA] } })
          : answer(url, o),
    );
    renderWithProviders(inDashboard(<NewBillPage />));
    fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
    const dialog = await screen.findByRole("dialog", { name: /New supplier bill/ });
    set(within(dialog).getAllByRole("combobox")[0], "s1");
    jest.useFakeTimers();
    await pick(0, "Acme Cola");
    await wait(50);
    const { cost } = boxes(0);
    expect(cost.value).toBe("8.25"); // the last price; the product's own cost shows "8.2500"
    focus(cost);
    marked = cost;
    await type(cost, "7", 2);
    await wait(200);
    await type(cost, "33000000014", 2);
    key(cost, "Enter");
    await reply();
    await reply();
    screen.getByText("Check line 1: 733000000014 may be one code.");
    screen.getByText("Cost has changed.");
    expect(boxes(0).cost.value).toBe("7");
  });
});

describe("New bill, another line's scan", () => {
  it("the empty line left alone on the bill keeps the cost typed on it", async () => {
    await pages["New bill"].open([["", "1"]]);
    await type(boxes(1).cost, "4.50", 250);
    await scan(boxes(0).qty, B);
    removeLine(0);
    await reply();
    expect(shown()).toEqual([" | 1 |  | 4.5", BAG_1]);
  });
});

describe("New bill, the camera of a line", () => {
  const camera = () => screen.getAllByRole("button", { name: "camera: Scan product barcode" });
  it("a filled line stays, the scan counts; an empty one takes it", async () => {
    await pages["New bill"].open([["", "1"]]);
    mockCamera = B;
    fireEvent.click(camera()[1]);
    await reply();
    mockCamera = K;
    fireEvent.click(camera()[0]);
    await reply();
    expect(shown()).toEqual([COLA_3, BAG_1, CRATE_1]);
  });
});

describe("text over a product's name (part C)", () => {
  it("New bill: the emptied field takes the product off, and Freight is sent as text", async () => {
    await pages["New bill"].open();
    set(boxes(0).name, "");
    await type(boxes(0).name, "Freight", 150);
    act(() => boxes(0).name.blur());
    expect(shown()).toEqual(["Freight | 3 |  | 9.99"]);
    press("Create bill");
    await wait(0);
    expect(sent()).toEqual([["Freight 3 x 9.99"]]);
  });

  it("New bill: typed over and left without a pick, it shows and sends the product", async () => {
    await pages["New bill"].open();
    focus(boxes(0).name);
    set(boxes(0).name, "Freight");
    expect(boxes(0).name).toHaveValue("Freight");
    act(() => boxes(0).name.blur());
    expect(shown()).toEqual([COLA_3]);
    press("Create bill");
    await wait(0);
    expect(sent()).toEqual([["cola 3 x 9.99"]]);
  });

  it("New bill: Cola 3 emptied, then Bag and Cola scanned there: Bag 3, Cola 1", async () => {
    await pages["New bill"].open();
    set(boxes(0).name, "");
    await scan(boxes(0).name, B);
    await scan(boxes(0).name, C);
    await reply();
    await reply();
    expect(shown().map((l) => l.split(" | ").slice(0, 2).join(" "))).toEqual([
      "Acme Bag 3",
      "Acme Cola 1",
    ]);
  });

  it("W-3302, New bill: the same, and Cola answers first: still Bag 3, Cola 1", async () => {
    await pages["New bill"].open();
    set(boxes(0).name, "");
    await scan(boxes(0).name, B);
    await scan(boxes(0).name, C);
    answers.reverse();
    await reply(1);
    await reply();
    expect(shown().map((l) => l.split(" | ").slice(0, 2).join(" "))).toEqual([
      "Acme Bag 3",
      "Acme Cola 1",
    ]);
  });

  it.each(Object.keys(pages) as Array<keyof typeof pages>)(
    "%s: Put it back, then the code is sent as the line's text",
    async (name) => {
      await pages[name].open([["", "1"]]);
      // On a saved draft a line without a product has its text in Description.
      const text = screen.queryByPlaceholderText<HTMLInputElement>("Description") ?? boxes(1).name;
      await scan(text, NONE);
      await reply();
      expect(text).toHaveValue("");
      press("Put it back");
      expect(text).toHaveValue(NONE);
      set(boxes(1).cost, "2");
      press(pages[name].save);
      await wait(0);
      expect(sent()).toEqual([["cola 3 x 9.99", `${NONE} 1 x 2`]]);
    },
  );
});

it("a saved draft names the line that Save leaves out for its quantity of 0", async () => {
  await pages["saved draft"].open([["Acme Bag", "2"]]);
  set(boxes(0).qty, "0");
  press(/save changes/i);
  await wait(0);
  expect(sent()).toEqual([["bag 2 x 9.99"]]);
  screen.getByText("Left out, no quantity: Acme Cola");
});

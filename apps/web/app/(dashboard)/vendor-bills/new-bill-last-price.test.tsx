import * as React from "react";
import { act, cleanup, screen, within, fireEvent } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import VendorBillsPage from "./page";

/**
 * W-3053: under a New bill line stands what this supplier last charged, with one tap to use it. Every road compares two
 * walks: nobody taps = the page without last prices; tapped = the page where that figure is typed at the same moment.
 */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams("tab=inventory"),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
const mockUser = { id: "u1", tenantSlug: "acme" };
jest.mock("@/lib/auth", () => ({
  ...jest.requireActual("@/lib/auth"),
  getStoredUser: () => mockUser,
}));
const mockPost = jest.fn();
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    post: (...a: unknown[]) => mockPost(...a),
  },
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/lib/api/vendor-bills", () => ({
  ...jest.requireActual("@/lib/api/vendor-bills"),
  useVendorBills: () => ({
    data: { data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 1, needsMappingCount: 0 } },
    isLoading: false,
    isError: false,
  }),
  useBulkDeleteVendorBills: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useSuppliers: () => ({
    data: [
      { id: "s1", name: "Acme Supply" },
      { id: "s2", name: "Acme Other" },
    ],
  }),
  usePurchaseOrders: () => ({ data: { data: [{ id: "po1", poNumber: "PO-1", status: "SENT" }] } }),
  usePurchaseOrder: () => ({ data: undefined }),
}));

const YEAR = new Date().getFullYear();
const COLA = {
  id: "p12",
  name: "Acme Cola",
  unit: "piece",
  averageCost: "0.8333",
  unitsPerBox: 12,
  pricePerUnit: "15",
};
const BAG = { ...COLA, id: "pB", name: "Acme Bag", averageCost: "0.5", unitsPerBox: 24 };
const NIL = { ...COLA, id: "pN", name: "Acme Nil", averageCost: null, unitsPerBox: 1 };
const last = (unitCost: number) => ({
  productId: "p12",
  packSize: 12,
  unitCost,
  billedOn: `${YEAR}-12-03T00:00:00.000Z`,
});
type Read = () => Promise<{ data: ReturnType<typeof last>[] }>;
const giving =
  (...rows: ReturnType<typeof last>[]): Read =>
  () =>
    Promise.resolve({ data: rows });

let product: Record<string, unknown>;
let s1: Read;
const settled = async () => {
  for (let n = 0; n < 4; n++) await act(() => new Promise<void>((done) => setTimeout(done, 2)));
};

const SCANNED = "2026-11-27";
/** A stand-in for the API: the keys of saved bills, and the same-lines check against bills made from a scan. */
function server() {
  const st = {
    saved: [] as { key: string; body: string; items: Record<string, number>[] }[],
    lose: 0,
    refuse: 0,
  };
  mockPost.mockImplementation((url: string, body: any, cfg: any) => {
    if (url !== "/vendor-bills") return Promise.resolve({ data: {} });
    const key = cfg.headers["Idempotency-Key"];
    const sending = JSON.stringify(body);
    const refuse = (data: object, status = 409) =>
      Promise.reject(Object.assign(new Error("x"), { response: { status, data } }));
    const was = st.saved.findIndex((s) => s.key === key);
    if (was >= 0)
      return st.saved[was].body === sending
        ? Promise.resolve({ data: { id: `b${was}`, status: "DRAFT", replayed: true } })
        : refuse({ code: "VENDOR_BILL_KEY_CONFLICT", savedBillId: `b${was}` });
    if (st.refuse-- > 0) return refuse({ message: "no" }, 400);
    const now = body.items.map((l: any) => `${l.qty}@${Number(l.unitCost)}`).join();
    if (!body.allowDuplicate && ["1@10", "1@12"].includes(now))
      return refuse({
        code: "DUPLICATE_VENDOR_BILL",
        message: "m",
        duplicate: {
          billId: "b9",
          billNumber: "BILL-0012",
          billDate: `${SCANNED}T00:00:00.000Z`,
          receivedDate: null,
          totalOwed: 9.5,
          resumable: false,
          matchedBy: "lines",
        },
      });
    st.saved.push({ key, body: sending, items: body.items });
    if (st.lose-- > 0) return Promise.reject(new Error("timeout"));
    return Promise.resolve({ data: { id: `b${st.saved.length - 1}`, status: "DRAFT" } });
  });
  return st;
}

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  product = COLA;
  s1 = giving();
  mockGet.mockImplementation((url: string, o?: { params?: Record<string, string> }) => {
    if (url.startsWith("/products/barcode/")) return Promise.resolve({ data: product });
    if (url === "/products") return Promise.resolve({ data: { data: [product] } });
    if (url === "/vendor-bills/last-prices")
      return o!.params!.supplierId === "s1" ? s1() : giving()();
    return Promise.resolve({ data: {} });
  });
});

const set = (el: Element, value: string) => fireEvent.change(el, { target: { value } });
const box = (d: HTMLElement, field: string, i = 0) =>
  d.querySelector(`#vb-${field}-${i}`) as HTMLInputElement;
const press = (name: string | RegExp) => (d: HTMLElement) =>
  void fireEvent.click(within(d).getByRole("button", { name }));
const pick =
  (p: typeof COLA | typeof NIL, line = 0) =>
  async (d: HTMLElement) => {
    product = p;
    const search = within(d).getAllByPlaceholderText(/Search product/)[line];
    set(search, "Acme");
    set(search, p.name);
    fireEvent.mouseDown(await screen.findByRole("option", { name: new RegExp(p.name) }));
  };
async function opened() {
  const buttons = await screen.findAllByRole("button", { name: "New bill", hidden: true });
  fireEvent.click(buttons[buttons.length - 1]);
  const dialogs = await screen.findAllByRole("dialog", { name: /New supplier bill/ });
  await settled();
  return dialogs[dialogs.length - 1];
}
const scan = (d: HTMLElement) => {
  const input = within(d).getByPlaceholderText(/Scan barcode/);
  set(input, "C-1");
  fireEvent.keyDown(input, { key: "Enter" });
};
const lab = (d: HTMLElement, re: RegExp) => {
  const l = [...d.querySelectorAll("label")].find((x) => re.test(x.textContent!) && x.htmlFor)!;
  return d.querySelector(`[id="${l.htmlFor}"]`)!;
};
const DO: Record<string, (d: HTMLElement) => unknown> = {
  s1: (d) => set(lab(d, /^Supplier/), "s1"),
  s2: (d) => set(lab(d, /^Supplier/), "s2"),
  dates: (d) => d.querySelectorAll('input[type="date"]').forEach((el) => set(el, "2026-12-27")),
  scannedDay: (d) => set(d.querySelectorAll('input[type="date"]')[0], SCANNED),
  scan,
  scanBag: (d) => {
    product = BAG;
    scan(d);
  },
  cola: pick(COLA),
  bag: pick(BAG),
  nil: pick(NIL),
  pack12: (d) => set(box(d, "pack"), "12"),
  pack24: (d) => set(box(d, "pack"), "24"),
  cost10: (d) => set(box(d, "cost"), "10"),
  cost11: (d) => set(box(d, "cost"), "11"),
  bagCost11: (d) => set(box(d, "cost", 1), "11"),
  qty2: (d) => set(box(d, "qty"), "2"),
  note: (d) => set(within(d).getByPlaceholderText(/Internal notes/), "two pallets"),
  number: (d) => set(lab(d, /Supplier's invoice no/), "INV-7"),
  order: (d) => set(within(d).getByDisplayValue("No linked PO"), "po1"),
  unorder: (d) => set(within(d).getByDisplayValue("PO-1"), ""),
  pieces: press(/^\d+ pieces?,/),
  cases: press(/^\d+ cases?,/),
  create: press("Create bill"),
  anyway: press(/Create anyway/),
  use: press("Use 10.00"),
  qty13: (d) => set(box(d, "qty"), "13"),
  add: press("Add Item"),
  remove: (d) => fireEvent.click(box(d, "cost").closest(".grid")!.querySelector("button")!),
  cola2: pick(COLA, 1),
  bag2: pick(BAG, 1),
};
const ending = (d: HTMLElement) => {
  if (!d.isConnected) return "closed";
  if (/first try was saved/.test(d.textContent!)) return "says saved";
  return /Create anyway/.test(d.textContent!) ? "asks" : "open";
};

/** `how`: "tap" presses Use on line 0 after step `at` (null when it does not stand there); "type" types `cost` there. */
async function walk(steps: string[], price: number | undefined, how = "none", at = -1, cost = "") {
  const st = server();
  let arrive = () => {};
  s1 = price ? giving(last(price)) : giving();
  let ui = renderWithProviders(<VendorBillsPage />);
  let d = await opened();
  let used = "";
  for (let n = 0; n < steps.length; n++) {
    const step = steps[n];
    if (step === "lose") st.lose = 1;
    else if (step === "refuse") st.refuse = 1;
    else if (step === "slow")
      s1 = () => new Promise((done) => (arrive = () => done({ data: price ? [last(price)] : [] })));
    else if (step === "arrive") arrive();
    else if (step === "dearer") s1 = price ? giving(last(12)) : giving();
    else if (step === "voided") s1 = giving();
    else if (step === "reload" || step === "second tab") {
      if (step === "reload") ui.unmount();
      product = COLA;
      ui = renderWithProviders(<VendorBillsPage />);
      d = await opened();
    } else await DO[step](d);
    await settled();
    if (n === at && d.isConnected && box(d, "cost")) {
      if (how === "tap") {
        const b = within(d).queryAllByRole("button", { name: /^Use \d+\.\d+$/ })[0];
        if (!b) return void cleanup();
        used = b.textContent!.slice(4);
        fireEvent.click(b);
      } else if (how === "type") set(box(d, "cost"), cost);
      await settled();
    }
  }
  if (how === "tap" && !used) return void cleanup();
  const shown = d.isConnected ? [0, 1].map((i) => box(d, "cost", i)?.value) : [];
  const total = d.isConnected ? /Total: \$[\d,]+\.\d\d/.exec(d.textContent!)?.[0] : "";
  for (let n = 0; n < 3 && ending(d) === "open"; n++) {
    DO.create(d);
    await settled();
  }
  const sends = mockPost.mock.calls.filter((c) => c[0] === "/vendor-bills");
  const sent = sends.map((c) => JSON.stringify(c[1]));
  const keys = new Set(sends.map((c) => c[2].headers["Idempotency-Key"])).size;
  const out = { shown, total, bills: st.saved.map((b) => b.body), ends: ending(d), sent, keys };
  cleanup();
  return { out, used };
}

const START = ["s1", "dates", "scan"];
const LOST = [...START, "lose", "create"];
const EARLY = ["dates", "scan", "s1"];
const EARLY_LOST = [...EARLY, "lose", "create"];
const TWO_LOST = [...EARLY, "add", "cola2", "lose", "create"];
const TYPED = [...START, "cost10", "create"];
/** Name and steps; Create is pressed at the end until the form closes or says something. */
const ROADS: [string, string[]][] = [
  ["scan", START],
  ["scan twice", [...START, "scan"]],
  ["picked by hand", ["s1", "dates", "cola"]],
  ["line before the supplier", ["dates", "scan", "s1"]],
  ["other supplier", [...START, "s2"]],
  ["other supplier and back", [...START, "s2", "s1"]],
  ["order", [...START, "order"]],
  ["order and off again", [...START, "order", "unorder"]],
  ["cost typed", [...START, "cost11"]],
  ["cost typed, other supplier", [...START, "cost11", "s2"]],
  ["cost typed, other product", [...START, "cost11", "bag"]],
  ["a line beside a typed one", [...START, "scanBag", "bagCost11"]],
  ["pack 24", [...START, "pack24"]],
  ["pack 24, then 12", [...START, "pack24", "pack12"]],
  ["pieces", [...START, "pieces"]],
  ["pieces and back", [...START, "pieces", "cases"]],
  ["pieces, order", [...START, "pieces", "order"]],
  ["other product", [...START, "bag"]],
  ["other product and back", [...START, "bag", "cola"]],
  ["pack 24, other product", [...START, "pack24", "bag"]],
  [
    "pack typed, other, no-cost and first product",
    [...START, "pack24", "pack12", "bag", "nil", "cola"],
  ],
  ["no-cost product and back", [...START, "nil", "cola"]],
  ["price read out, sent", ["slow", "s1", "dates", "scan"]],
  ["price read late", ["slow", "s1", "dates", "scan", "arrive"]],
  ["lost, then the price arrives", ["slow", "s1", "dates", "scan", "lose", "create", "arrive"]],
  ["lost, nothing", LOST],
  ["lost, note", [...LOST, "note"]],
  ["lost, number", [...LOST, "number"]],
  ["lost, qty", [...LOST, "qty2"]],
  ["lost, cost", [...LOST, "cost11"]],
  ["lost, pack", [...LOST, "pack24"]],
  ["lost, other supplier", [...LOST, "s2"]],
  ["lost, order", [...LOST, "order"]],
  ["lost, scan again", [...LOST, "scan"]],
  ["lost, other product", [...LOST, "bag"]],
  ["lost, reload", [...LOST, "reload"]],
  ["lost, reload, note", [...LOST, "reload", "note"]],
  ["lost, reload, qty", [...LOST, "reload", "qty2"]],
  ["lost, reload, other supplier", [...LOST, "reload", "s2"]],
  ["lost, a dearer bill since, reload", [...LOST, "dearer", "reload"]],
  ["lost, second tab", [...LOST, "second tab"]],
  ["lost, second tab, qty", [...LOST, "second tab", "qty2"]],
  ["kept, a dearer bill since", [...START, "dearer", "reload"]],
  ["kept, that bill voided since", [...START, "voided", "reload"]],
  ["kept", [...START, "reload"]],
  ["kept, picked again", [...START, "reload", "cola"]],
  ["kept, cost typed", [...START, "cost11", "reload"]],
  ["refused, same product", [...START, "refuse", "create", "cola"]],
  ["refused, supplier and back", [...START, "refuse", "create", "s2", "s1"]],
  ["refused, qty", [...START, "refuse", "create", "qty2"]],
  ["not sent, same product", [...EARLY, "cola"]],
  ["early, lost, same product", [...EARLY_LOST, "cola"]],
  ["early, lost, other product and back", [...EARLY_LOST, "bag", "cola"]],
  ["early, lost, removed, scanned", [...EARLY_LOST, "add", "remove", "scan"]],
  ["early, lost, reload, same product", [...EARLY_LOST, "reload", "cola"]],
  ["early, lost, second tab, same", [...EARLY_LOST, "second tab", "cola"]],
  ["early, lost, supplier and back", [...EARLY_LOST, "s2", "s1", "cola"]],
  [
    "price read out, lost, arrives, same product",
    ["slow", "s1", "dates", "scan", "lose", "create", "arrive", "cola"],
  ],
  ["lost, dearer, reload, same", [...LOST, "dearer", "reload", "cola"]],
  [
    "lost, dearer, reload, removed, scanned",
    [...LOST, "dearer", "reload", "add", "remove", "scan"],
  ],
  ["lost, dearer, supplier and back", [...LOST, "dearer", "s2", "s1", "cola"]],
  ["one product at two prices, lost, second again", [...TWO_LOST, "cola2"]],
  ["the same, by another product", [...TWO_LOST, "bag2", "cola2"]],
  ["the same, after a reload", [...TWO_LOST, "reload", "cola2"]],
  ["the same, first line again", [...TWO_LOST, "cola"]],
  ["10 typed", TYPED],
  ["10 typed, anyway", [...TYPED, "anyway"]],
  ["10 typed, anyway lost", [...TYPED, "lose", "anyway"]],
  ["10 typed, anyway lost, qty", [...TYPED, "lose", "anyway", "qty2"]],
  ["10 typed, anyway lost, reload", [...TYPED, "lose", "anyway", "reload"]],
  ["kept, scanned day", [...START, "scannedDay", "reload"]],
  ["asked, reload", [...START, "create", "reload"]],
  ["scanned day, lost, note", [...START, "scannedDay", "lose", "create", "note"]],
  [
    "scanned day, lost, reload, number",
    [...START, "scannedDay", "lose", "create", "reload", "number"],
  ],
  [
    "refused, voided, supplier and back, same",
    [...START, "refuse", "create", "voided", "s2", "s1", "cola"],
  ],
  ["lost, voided, reload, same", [...LOST, "voided", "reload", "cola"]],
  ["two lines", [...START, "scanBag"]],
  ["13 of it", [...START, "qty2", "scan"]],
];
let taps = 0;

it.each(ROADS)(
  "%s",
  async (_road, steps) => {
    const again = (price?: number, ...how: [string?, number?, string?]) => {
      localStorage.clear();
      product = COLA;
      mockPost.mockClear();
      return walk(steps, price, ...how);
    };
    const base = await again();
    expect(await again(10)).toEqual(base);
    // Tapped at the first moment the button stands, and after the last step.
    const end = steps.length - 1;
    let at = steps.findIndex((s) => s === "scan" || s === "cola");
    let tap = await again(10, "tap", at);
    while (!tap && at < end) tap = await again(10, "tap", ++at);
    for (; tap; at = end) {
      const typed = await again(undefined, "type", at, tap.used);
      expect(tap.out).toEqual(typed!.out);
      taps++;
      tap = at < end ? await again(10, "tap", end) : undefined;
    }
  },
  60000,
);

it("the button was pressed on every road that offers it", () => expect(taps).toBeGreaterThan(100));

const bodies = () =>
  mockPost.mock.calls.filter((c) => c[0] === "/vendor-bills").map((c) => c[1].items);

/** What the person gets: the last bill was 10.00, the product's cost makes 9.9996. */
it.each<[string, string[], string, string, number, string]>([
  ["not tapped, 13 cases", [...START, "qty13"], "9.9996", "$129.99", 1, "closed"],
  ["tapped, 13 cases", [...START, "qty13", "use"], "10.00", "$130.00", 1, "closed"],
  ["tapped, reopened", [...START, "qty13", "use", "reload"], "10.00", "$130.00", 1, "closed"],
  ["not tapped, a scanned bill at 10.00", START, "9.9996", "$10.00", 1, "closed"],
  [
    "tapped, a scanned bill at 10.00, another date",
    [...START, "use"],
    "10.00",
    "$10.00",
    0,
    "asks",
  ],
  [
    "tapped, the scanned bill's date, asked, reopened",
    [...START, "use", "scannedDay", "create", "reload"],
    "10.00",
    "$10.00",
    0,
    "asks",
  ],
])("%s", async (_name, steps, cost, total, bills, ends) => {
  const { out } = (await walk(steps, 10))!;
  expect([out.shown[0], out.total, out.bills.length, out.ends]).toEqual([
    cost,
    `Total: ${total}`,
    bills,
    ends,
  ]);
  expect(JSON.stringify(bodies())).not.toContain("fillCost");
});

const form = async (steps: string[], price: number) => {
  server();
  s1 = giving(last(price));
  renderWithProviders(<VendorBillsPage />);
  const d = await opened();
  for (const step of steps) {
    await DO[step](d);
    await settled();
  }
  return d;
};

it("says the last bill beside the product's own cost; after the tap the button stays and does nothing", async () => {
  const d = await form(START, 10);
  expect(box(d, "cost").value).toBe("9.9996");
  expect(within(d).getByText(`Last bill 10.00 on Dec 3, ${YEAR}`)).toBeInTheDocument();
  const button = within(d).getByRole("button", { name: "Use 10.00" });
  fireEvent.click(button);
  expect(box(d, "cost").value).toBe("10.00");
  expect(button).toHaveTextContent("In use");
  fireEvent.click(button);
  expect(box(d, "cost").value).toBe("10.00");
  DO.cost11(d);
  expect(button).toHaveTextContent("Use 10.00");
});

it.each<[string, string[], number]>([
  ["an order linked", [...START, "order"], 10],
  ["another supplier", [...START, "s2"], 10],
  ["another case size", [...START, "pack24"], 10],
  ["pieces", [...START, "pieces"], 10],
  ["40.00 against a box price of 15.00", START, 40],
])("no offer: %s", async (_name, steps, price) => {
  const d = await form(steps, price);
  expect(within(d).queryByText(/^Last bill/)).toBeNull();
  // It would stand here otherwise.
  expect(mockGet).toHaveBeenCalledWith("/vendor-bills/last-prices", expect.anything());
});

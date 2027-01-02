import * as React from "react";
import { act, cleanup, screen, within, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderWithProviders } from "@/test-utils/render";
import VendorBillsPage from "./page";

/**
 * W-3053: a New bill line whose cost nobody typed shows and sends what this supplier last charged. Every road runs
 * twice, without a last price (as the page always was) and with one: the bills made and the ending must be the same.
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
const last = (unitCost: number, packSize: number | null = 12, day = "12-03") => ({
  productId: "p12",
  packSize,
  unitCost,
  billedOn: `${YEAR}-${day}`,
});
type Read = () => Promise<{ data: ReturnType<typeof last>[] }>;
const giving =
  (...rows: ReturnType<typeof last>[]): Read =>
  () =>
    Promise.resolve({ data: rows });

let product: Record<string, unknown>;
/** What a line with "p12" on it is, when a case needs another product than the Cola of the roads. */
let cola: Record<string, unknown>;
/** The read of the lines' own products never answers. */
let productsOut = false;
let s1: Read;
const settled = async () => {
  for (let n = 0; n < 4; n++) await act(() => new Promise<void>((done) => setTimeout(done, 2)));
};

/** Keys of saved bills, and the same-lines check against scanned bills, as in the API's create-replay DB spec. */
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
    // As the server: a bill with a last price stops only for a bill of its own day.
    const sameDay = body.billDate === "2026-11-27";
    const at = (cost: "unitCost" | "fillCost") =>
      body.items.map((l: any) => `${l.qty}@${Number(l[cost] ?? l.unitCost)}`).join();
    const filled = at("fillCost") !== at("unitCost");
    const lines =
      filled && !sameDay ? "" : [at("unitCost"), at("fillCost")].find((l) => l === "1@10");
    if (!body.allowDuplicate && lines === "1@10")
      return refuse({
        code: "DUPLICATE_VENDOR_BILL",
        message: "m",
        duplicate: {
          billId: "b9",
          billNumber: "BILL-0012",
          billDate: "2026-11-27T00:00:00.000Z",
          receivedDate: null,
          totalOwed: 10,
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
  cola = product = COLA;
  productsOut = false;
  s1 = giving();
  mockGet.mockImplementation((url: string, o?: { params?: Record<string, string> }) => {
    if (url.startsWith("/products/barcode/")) return Promise.resolve({ data: product });
    if (url === "/products" && o?.params?.ids)
      return productsOut
        ? new Promise(() => {})
        : Promise.resolve({ data: { data: [cola, BAG, NIL] } });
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
const DO: Record<string, (d: HTMLElement) => unknown> = {
  s1: (d) => set(within(d).getByLabelText("Supplier"), "s1"),
  s2: (d) => set(within(d).getByLabelText("Supplier"), "s2"),
  dates: (d) => d.querySelectorAll('input[type="date"]').forEach((el) => set(el, "2026-12-27")),
  scanDay: (d) => set(d.querySelector('input[type="date"]')!, "2026-11-27"),
  scan,
  scanBag: (d) => {
    product = BAG;
    scan(d);
  },
  cola: pick(COLA),
  bag: pick(BAG),
  nil: pick(NIL),
  pack12: (d) => set(box(d, "pack"), "12"),
  pack2: (d) => set(box(d, "pack"), "2"),
  pack24: (d) => set(box(d, "pack"), "24"),
  cost10: (d) => set(box(d, "cost"), "10"),
  cost11: (d) => set(box(d, "cost"), "11"),
  bagCost11: (d) => set(box(d, "cost", 1), "11"),
  qty2: (d) => set(box(d, "qty"), "2"),
  note: (d) => set(within(d).getByPlaceholderText(/Internal notes/), "two pallets"),
  number: (d) => set(within(d).getByLabelText(/Supplier's invoice no/), "INV-7"),
  order: (d) => set(within(d).getByDisplayValue("No linked PO"), "po1"),
  unorder: (d) => set(within(d).getByDisplayValue("PO-1"), ""),
  pieces: press(/^\d+ pieces?,/),
  cases: press(/^\d+ cases?,/),
  qty13: (d) => set(box(d, "qty"), "13"),
  qty100: (d) => set(box(d, "qty"), "100"),
  cancel: press("Cancel"),
  create: press("Create bill"),
  anyway: press(/Create anyway/),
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

const totalOf = (d: HTMLElement) => /Total: \$([\d,]+\.\d\d)/.exec(d.textContent!)?.[1] ?? "";
const noteOf = (d: HTMLElement) => /Last billed \w+ \d+/.exec(d.textContent!)?.[0] ?? "";

/** Walks the steps, then presses Create bill until the form closes or says something. `trail`: what each step showed. */
async function walk(steps: string[], prices?: number | ReturnType<typeof last>[]) {
  const st = server();
  const rows = typeof prices === "number" ? [last(prices)] : (prices ?? []);
  let arrive = () => {};
  s1 = giving(...rows);
  let ui = renderWithProviders(<VendorBillsPage />);
  let d = await opened();
  const trail: string[] = [];
  for (const step of steps) {
    if (step === "lose") st.lose = 1;
    else if (step === "refuse") st.refuse = 1;
    else if (step === "slow")
      s1 = () => new Promise((done) => (arrive = () => done({ data: rows })));
    else if (step === "arrive") arrive();
    else if (step === "fails") s1 = () => Promise.reject(new Error("x"));
    else if (step === "no route")
      s1 = () => Promise.reject(Object.assign(new Error("x"), { response: { status: 404 } }));
    else if (step === "dearer") s1 = giving(...(prices ? [last(12)] : []));
    else if (step === "cost moved") cola = { ...cola, averageCost: "10" };
    else if (step === "voided") s1 = giving();
    else if (step === "products out") productsOut = true;
    else if (step === "products in") productsOut = false;
    else if (step === "reopen") {
      product = cola;
      d = await opened();
    } else if (step === "reload" || step === "second tab") {
      if (step === "reload") ui.unmount();
      product = cola;
      ui = renderWithProviders(<VendorBillsPage />);
      d = await opened();
    } else await DO[step](d);
    await settled();
    trail.push(d.isConnected ? box(d, "cost").value : "");
  }
  const shown = d.isConnected ? box(d, "cost").value : "";
  const [total, note] = d.isConnected ? [totalOf(d), noteOf(d)] : ["", ""];
  for (let n = 0; n < 3 && ending(d) === "open"; n++) {
    DO.create(d);
    await settled();
  }
  const bills = st.saved.length;
  return { shown, total, note, trail, bills, ends: ending(d), items: st.saved[0]?.items };
}

const START = ["s1", "dates", "scan"];
const LOST = [...START, "lose", "create"];
const EARLY = ["dates", "scan", "s1"];
const EARLY_LOST = [...EARLY, "lose", "create"];
const TWO_LOST = [...EARLY, "add", "cola2", "lose", "create"];
const TYPED = [...START, "cost10", "create"];
const F = "9.9996";
const L = "10.00";
/** Name, steps, the cost without a last price, the cost with 10.00, bills made, how it ends. */
const ROADS: [string, string[], string, string, number, string][] = [
  ["scan", START, F, L, 1, "closed"],
  ["scan twice", [...START, "scan"], F, L, 1, "closed"],
  ["picked by hand", ["s1", "dates", "cola"], F, L, 1, "closed"],
  ["line before the supplier", ["dates", "scan", "s1"], F, L, 1, "closed"],
  ["other supplier", [...START, "s2"], F, F, 1, "closed"],
  ["other supplier and back", [...START, "s2", "s1"], F, L, 1, "closed"],
  ["order", [...START, "order"], F, F, 1, "closed"],
  ["order and off again", [...START, "order", "unorder"], F, L, 1, "closed"],
  ["cost typed", [...START, "cost11"], "11", "11", 1, "closed"],
  ["cost typed, other supplier", [...START, "cost11", "s2"], "11", "11", 1, "closed"],
  ["cost typed, other product", [...START, "cost11", "bag"], "11", "11", 1, "closed"],
  ["a line beside a typed one", [...START, "scanBag", "bagCost11"], F, L, 1, "closed"],
  ["pack 24", [...START, "pack24"], F, F, 1, "closed"],
  ["pack 24, then 12", [...START, "pack24", "pack12"], F, L, 1, "closed"],
  ["pieces", [...START, "pieces"], "0.8333", "0.8333", 1, "closed"],
  ["pieces and back", [...START, "pieces", "cases"], F, L, 1, "closed"],
  ["pieces, order", [...START, "pieces", "order"], "0.8333", "0.8333", 1, "closed"],
  ["other product", [...START, "bag"], "12.0000", "12.0000", 1, "closed"],
  ["other product and back", [...START, "bag", "cola"], F, L, 1, "closed"],
  ["pack 24, other product", [...START, "pack24", "bag"], F, F, 1, "closed"],
  [
    "pack typed, other, no-cost and first product",
    [...START, "pack24", "pack12", "bag", "nil", "cola"],
    F,
    F,
    1,
    "closed",
  ],
  ["no-cost product and back", [...START, "nil", "cola"], F, L, 1, "closed"],
  ["price read out, sent", ["slow", "s1", "dates", "scan"], F, F, 1, "closed"],
  ["price read late", ["slow", "s1", "dates", "scan", "arrive"], F, L, 1, "closed"],
  [
    "lost, then the price arrives",
    ["slow", "s1", "dates", "scan", "lose", "create", "arrive"],
    F,
    F,
    1,
    "closed",
  ],
  ["lost, nothing", LOST, F, L, 1, "closed"],
  ["lost, note", [...LOST, "note"], F, L, 1, "says saved"],
  ["lost, number", [...LOST, "number"], F, L, 1, "says saved"],
  ["lost, qty", [...LOST, "qty2"], F, L, 1, "says saved"],
  ["lost, cost", [...LOST, "cost11"], "11", "11", 1, "says saved"],
  ["lost, pack", [...LOST, "pack24"], F, F, 1, "says saved"],
  ["lost, other supplier", [...LOST, "s2"], F, F, 1, "says saved"],
  ["lost, order", [...LOST, "order"], F, F, 1, "says saved"],
  ["lost, scan again", [...LOST, "scan"], F, L, 1, "says saved"],
  ["lost, other product", [...LOST, "bag"], "12.0000", "12.0000", 1, "says saved"],
  ["lost, reload", [...LOST, "reload"], F, L, 1, "closed"],
  ["lost, reload, note", [...LOST, "reload", "note"], F, L, 1, "says saved"],
  ["lost, reload, qty", [...LOST, "reload", "qty2"], F, L, 1, "says saved"],
  ["lost, reload, other supplier", [...LOST, "reload", "s2"], F, F, 1, "says saved"],
  ["lost, a dearer bill since, reload", [...LOST, "dearer", "reload"], F, L, 1, "closed"],
  ["lost, second tab", [...LOST, "second tab"], F, L, 1, "closed"],
  ["lost, second tab, qty", [...LOST, "second tab", "qty2"], F, L, 1, "says saved"],
  ["kept, a dearer bill since", [...START, "dearer", "reload"], F, L, 1, "closed"],
  ["refused, same product", [...START, "refuse", "create", "cola"], F, L, 1, "closed"],
  ["refused, supplier and back", [...START, "refuse", "create", "s2", "s1"], F, L, 1, "closed"],
  ["refused, qty", [...START, "refuse", "create", "qty2"], F, L, 1, "closed"],
  ["not sent, same product", [...EARLY, "cola"], F, L, 1, "closed"],
  ["early, lost, same product", [...EARLY_LOST, "cola"], F, L, 1, "closed"],
  ["early, lost, other product and back", [...EARLY_LOST, "bag", "cola"], F, L, 1, "closed"],
  ["early, lost, removed, scanned", [...EARLY_LOST, "add", "remove", "scan"], F, L, 1, "closed"],
  ["early, lost, reload, same product", [...EARLY_LOST, "reload", "cola"], F, L, 1, "closed"],
  ["early, lost, second tab, same", [...EARLY_LOST, "second tab", "cola"], F, L, 1, "closed"],
  ["early, lost, supplier and back", [...EARLY_LOST, "s2", "s1", "cola"], F, L, 1, "closed"],
  [
    "price read out, lost, arrives, same product",
    ["slow", "s1", "dates", "scan", "lose", "create", "arrive", "cola"],
    F,
    F,
    1,
    "closed",
  ],
  ["lost, dearer, reload, same", [...LOST, "dearer", "reload", "cola"], F, L, 1, "closed"],
  [
    "lost, dearer, reload, removed, scanned",
    [...LOST, "dearer", "reload", "add", "remove", "scan"],
    F,
    L,
    1,
    "closed",
  ],
  ["lost, dearer, supplier and back", [...LOST, "dearer", "s2", "s1", "cola"], F, L, 1, "closed"],
  ["one product at two prices, lost, second again", [...TWO_LOST, "cola2"], F, L, 1, "closed"],
  ["the same, by another product", [...TWO_LOST, "bag2", "cola2"], F, L, 1, "closed"],
  ["the same, after a reload", [...TWO_LOST, "reload", "cola2"], F, L, 1, "closed"],
  ["the same, first line again", [...TWO_LOST, "cola"], F, L, 1, "closed"],
  [
    "lost, a dearer bill since, other supplier sent, back",
    [...LOST, "dearer", "s2", "create", "s1", "create"],
    "",
    "",
    1,
    "closed",
  ],
  [
    "lost while the product was still out",
    ["products out", ...LOST, "products in", "reload"],
    F,
    F,
    1,
    "closed",
  ],
  ["the next bill, the same again", [...START, "create", "reopen", ...START], F, L, 2, "closed"],
  ["10 typed", TYPED, "10", "10", 0, "asks"],
  ["10 typed, anyway", [...TYPED, "anyway"], "", "", 1, "closed"],
  ["10 typed, anyway lost", [...TYPED, "lose", "anyway"], "10", "10", 1, "asks"],
  ["10 typed, anyway lost, qty", [...TYPED, "lose", "anyway", "qty2"], "10", "10", 1, "asks"],
  ["10 typed, anyway lost, reload", [...TYPED, "lose", "anyway", "reload"], "10", "10", 1, "asks"],
];

describe.each([
  ["no last price", undefined],
  ["a last price of 10.00", 10],
])("%s", (_name, price) => {
  it.each(ROADS)("%s", async (_road, steps, without, withPrice, bills, ends) => {
    expect(await walk(steps, price)).toMatchObject({
      shown: price ? withPrice : without,
      bills,
      ends,
    });
  });
});

/**
 * The brief's table. Steps, last prices, the cost after the last step, the total, the note, bills made, how it ends.
 * `was`: the cost and the total on master, where no last price is read.
 */
const NOTE = "Last billed Dec 3";
const REFUSED = [...START, "refuse", "create"];
type Case = {
  steps: string[];
  prices?: ReturnType<typeof last>[];
  p12?: object;
  cost: string;
  total: string;
  note?: string;
  trail?: string[];
  ends?: string;
};
const TABLE: Record<string, Case> = {
  "S1 13 cases": { steps: [...START, "qty13"], cost: L, total: "130.00" },
  "S2 100 cases of 48": {
    steps: [...START, "qty100"],
    p12: { averageCost: "0.5208", unitsPerBox: 48 },
    prices: [last(25, 48)],
    cost: "25.00",
    total: "2,500.00",
  },
  "S3 100 cases of 144": {
    steps: [...START, "qty100"],
    p12: { averageCost: "0.0694", unitsPerBox: 144 },
    prices: [last(10, 144)],
    cost: L,
    total: "1,000.00",
  },
  "S4 closed and opened": {
    steps: [...START, "qty13", "cancel", "reopen"],
    p12: { averageCost: "0.7917" },
    cost: "9.5004",
    total: "123.51",
    note: "",
    trail: ["9.5004", "", "9.5004"],
  },
  "S5 product before the supplier": { steps: EARLY, cost: L, total: "10.00", trail: [F, L] },
  "S6 case size 24, only a 12 was billed": {
    steps: [...START, "pack24"],
    cost: F,
    total: "10.00",
    note: "",
  },
  "S7 case size 24, a 24 was billed": {
    steps: [...START, "pack24"],
    prices: [last(10), last(19, 24)],
    cost: F,
    total: "10.00",
    note: "",
  },
  "S8 pieces, then cases": {
    steps: [...START, "pieces", "cases"],
    cost: L,
    total: "10.00",
    trail: [L, "0.8333", L],
  },
  "S9 other supplier and back": {
    steps: [...START, "s2", "s1"],
    cost: L,
    total: "10.00",
    trail: [L, F, L],
  },
  "S10 cost typed, then another supplier": {
    steps: [...START, "cost11", "s2"],
    cost: "11",
    total: "11.00",
    note: "",
  },
  "S11 order linked, then off": {
    steps: [...START, "order", "unorder"],
    cost: L,
    total: "10.00",
    trail: [L, F, L],
  },
  "S12 40.00 on a 15.00 box": {
    steps: START,
    prices: [last(40)],
    cost: F,
    total: "10.00",
    note: "",
  },
  // A last price once typed in the wrong unit is not used: the line is as without one.
  "U1 a box price typed on a piece line": {
    steps: [...START, "pieces", "qty13"],
    prices: [last(10, 1)],
    cost: "0.8333",
    total: "10.83",
    note: "",
  },
  "U3 a piece price typed on a case line": {
    steps: [...START, "qty13"],
    prices: [last(0.83)],
    cost: F,
    total: "129.99",
    note: "",
  },
  "U4 a box of 2, its piece line at the box price": {
    steps: [...START, "pieces", "qty13"],
    p12: { averageCost: "5", unitsPerBox: 2 },
    prices: [last(10, 1)],
    cost: "5.0000",
    total: "65.00",
    note: "",
  },
  "U5 a piece price that went up": {
    steps: [...START, "pieces", "qty13"],
    prices: [last(0.85, 1)],
    cost: "0.8333",
    total: "10.83",
    note: "",
  },
  "U6 a piece price typed on a case of 24, the box holds 12": {
    steps: [...START, "pack24"],
    prices: [last(0.83, 24)],
    cost: F,
    total: "10.00",
    note: "",
  },
  "U7 a case of 24 above its share of the box price": {
    steps: [...START, "pack24"],
    prices: [last(30.01, 24)],
    cost: F,
    total: "10.00",
    note: "",
  },
  "U8 a good price for a case of 24, the line holds the cost of a 12": {
    steps: [...START, "pack24"],
    prices: [last(28, 24)],
    cost: F,
    total: "10.00",
    note: "",
  },
  "U8b a case of 24 at 30.00": {
    steps: [...START, "pack24"],
    prices: [last(30, 24)],
    cost: F,
    total: "10.00",
    note: "",
  },
  "U10 no selling price: a piece price that went up": {
    steps: [...START, "pieces"],
    p12: { pricePerUnit: null },
    prices: [last(0.85, 1)],
    cost: "0.8333",
    total: "0.83",
    note: "",
  },
  "V1 a box of 2, its box line at the piece price": {
    steps: [...START, "qty13"],
    p12: { averageCost: "5", unitsPerBox: 2 },
    prices: [last(5, 2)],
    cost: "10.0000",
    total: "130.00",
    note: "",
  },
  "V2 a box of 2 at 20.00, its piece line at the box price": {
    steps: [...START, "pieces", "qty13"],
    p12: { averageCost: "5", unitsPerBox: 2, pricePerUnit: "20" },
    prices: [last(10, 1)],
    cost: "5.0000",
    total: "65.00",
    note: "",
  },
  "V3 a box of 3 at 30.00, its piece line at the box price": {
    steps: [...START, "pieces", "qty13"],
    p12: { averageCost: "3.3333", unitsPerBox: 3, pricePerUnit: "30" },
    prices: [last(10, 1)],
    cost: "3.3333",
    total: "43.33",
    note: "",
  },
  "V4 no selling price, a piece line at the box price": {
    steps: [...START, "pieces", "qty13"],
    p12: { pricePerUnit: "0" },
    prices: [last(10, 1)],
    cost: "0.8333",
    total: "10.83",
    note: "",
  },
  "V6 a kept piece line, the product's cost is a box cost since": {
    steps: [...START, "pieces", "qty13", "cost moved", "reload"],
    p12: { pricePerUnit: null },
    prices: [last(10, 1)],
    cost: "0.8333",
    total: "10.83",
    note: "",
  },
  "V7 a wrong bill moved the cost, the supplier's box price is known": {
    steps: [...START, "pieces", "qty13"],
    p12: { averageCost: "7.5", unitsPerBox: 2, pricePerUnit: "20" },
    prices: [last(10, 1), last(10, 2)],
    cost: "7.5000",
    total: "97.50",
    note: "",
  },
  "V8 a case of 24 at 10.00, the line holds the cost of a 12: only the rounding goes": {
    steps: [...START, "pack24", "qty13"],

    prices: [last(10, 24)],
    cost: L,
    total: "130.00",
  },
  "a wrong bill moved the cost, a box of 2 at 15.00": {
    steps: [...START, "pieces", "qty13"],
    p12: { averageCost: "7.5", unitsPerBox: 2 },
    prices: [last(10, 1)],
    cost: "7.5000",
    total: "97.50",
    note: "",
  },
  "W1 a wrong bill moved the cost, no box price from the supplier": {
    steps: [...START, "pieces", "qty13"],
    p12: { averageCost: "7.5", unitsPerBox: 2, pricePerUnit: "20" },
    prices: [last(10, 1)],
    cost: "7.5000",
    total: "97.50",
    note: "",
  },
  "W2 a box of 2, its moved cost above the last box line": {
    steps: [...START, "qty13"],
    p12: { averageCost: "3.125", unitsPerBox: 2 },
    prices: [last(5, 2)],
    cost: "6.2500",
    total: "81.25",
    note: "",
  },
  "W3 a piece line at a box price that is now lower": {
    steps: [...START, "pieces", "qty13"],
    p12: { averageCost: "5", unitsPerBox: 2, pricePerUnit: "20" },
    prices: [last(6, 1)],
    cost: "5.0000",
    total: "65.00",
    note: "",
  },
  "W4 case size 2 typed on a box of 3": {
    steps: [...START, "pack2", "qty13"],
    p12: { averageCost: "2.0833", unitsPerBox: 3 },
    prices: [last(3.3333, 2)],
    cost: "6.2499",
    total: "81.25",
    note: "",
  },
  "W5 the price of a 24 typed on a box of 12": {
    steps: [...START, "qty13"],
    p12: { averageCost: "1.25", pricePerUnit: "30" },
    prices: [last(20)],
    cost: "15.0000",
    total: "195.00",
    note: "",
  },
  "X1 a case of 24 whose cost rounds up": {
    steps: [...START, "qty13"],
    p12: { averageCost: "0.4167", unitsPerBox: 24 },
    prices: [last(10, 24)],
    cost: "10.0008",
    total: "130.01",
    note: "",
  },
  "X2 a box of 12 at 10.01, a cent above the rounding": {
    steps: START,
    prices: [last(10.01)],
    cost: F,
    total: "10.00",
    note: "",
  },
  "X3 a box of 12 at 10.005, just above the rounding": {
    steps: START,
    prices: [last(10.005)],
    cost: F,
    total: "10.00",
    note: "",
  },
  "S13 read still out at Create, answer lost": {
    steps: ["slow", ...LOST, "arrive"],
    cost: F,
    total: "10.00",
    note: "",
  },
  "S14 lost, same product": { steps: [...LOST, "cola"], cost: L, total: "10.00" },
  "S14 lost, reload": { steps: [...LOST, "reload"], cost: L, total: "10.00" },
  "S14 lost, second tab": { steps: [...LOST, "second tab"], cost: L, total: "10.00" },
  "S14 lost, a 12.00 bill since": { steps: [...LOST, "dearer", "reload"], cost: L, total: "10.00" },
  "S14 lost, supplier and back": {
    steps: [...LOST, "dearer", "s2", "s1"],
    cost: L,
    total: "10.00",
  },
  "S15 lost, quantity": { steps: [...LOST, "qty2"], cost: L, total: "20.00", ends: "says saved" },
  "S15 lost, note": { steps: [...LOST, "note"], cost: L, total: "10.00", ends: "says saved" },
  "S16 refused, a 12.00 bill, supplier and back": {
    steps: [...REFUSED, "dearer", "s2", "s1"],
    cost: F,
    total: "10.00",
    note: "",
  },
  "S17 refused, last bill voided, supplier and back": {
    steps: [...REFUSED, "voided", "s2", "s1"],
    cost: F,
    total: "10.00",
    note: "",
  },
  "S18 read fails": { steps: ["fails", ...START], cost: F, total: "10.00", note: "" },
  "S18 old server": { steps: ["no route", ...START], cost: F, total: "10.00", note: "" },
};
it.each(Object.entries(TABLE))("%s", async (_name, row) => {
  cola = product = { ...COLA, ...row.p12 };
  const out = await walk(row.steps, row.prices ?? [last(10)]);
  expect([out.shown, out.total, out.note]).toEqual([row.cost, row.total, row.note ?? NOTE]);
  expect([out.bills, out.ends]).toEqual([1, row.ends ?? "closed"]);
  if (row.trail) expect(out.trail.slice(-row.trail.length)).toEqual(row.trail);
});

it.each([
  [
    "the line says nothing, a product sold by the piece",
    { unitsPerBox: 1 },
    [last(0.8333, null)],
    "0.8333",
  ],
  ["the line says nothing, a product sold by the case", {}, [last(10, null)], F],
  ["three decimals", { averageCost: "1.2656", unitsPerBox: 8 }, [last(10.125, 8)], "10.125"],
  ["four decimals", {}, [last(10.0001)], "10.0001"],
])("%s", async (_name, p12, prices, cost) => {
  cola = product = { ...COLA, ...p12 };
  const note = cost === F ? "" : NOTE;
  expect(await walk(START, prices)).toMatchObject({ shown: cost, note, bills: 1, ends: "closed" });
});

it.each([
  ["a product without a cost", null, 10],
  ["U11 a product without a cost, a good price", null, 9.5],
  ["U9 a product whose cost is a box cost, a good price", "10", 9.5],
])("%s: stays blank, no bill", async (_name, averageCost, price) => {
  cola = product = { ...COLA, averageCost };
  const out = await walk([...START, "qty2"], price);
  expect(out).toMatchObject({ shown: "", note: "", bills: 0, ends: "open" });
});

it("V5 no product cost, a box of 2 at the piece price: blank", async () => {
  cola = product = { ...COLA, averageCost: null, unitsPerBox: 2 };
  expect(await walk([...START, "qty13"], [last(5, 2)])).toMatchObject({
    shown: "",
    note: "",
    bills: 0,
  });
});

it("U2 the product's cost is a box cost: a piece line stays blank by a tap, and asks by a piece code", async () => {
  cola = product = { ...COLA, averageCost: "10" };
  const tapped = await walk([...START, "pieces"], [last(10, 1)]);
  expect(tapped).toMatchObject({ shown: "", note: "", bills: 0 });
  cleanup();
  localStorage.clear();
  // A piece price once typed on its case line: blank too, as without a last price.
  expect(await walk(START, [last(0.83)])).toMatchObject({ shown: "", note: "", bills: 0 });
  cleanup();
  localStorage.clear();
  product = { ...cola, scanMatch: { levels: ["UNIT"] } };
  server();
  s1 = giving(last(10, 1));
  renderWithProviders(<VendorBillsPage />);
  const d = await opened();
  for (const step of START) {
    await DO[step](d);
    await settled();
  }
  expect(box(d, "cost").value).toBe("10.0000");
  expect(d).toHaveTextContent(/for 1 piece or for a box of 12\?/);
});

it("a bill closed while the price was still being read takes it when opened again", async () => {
  const out = await walk(["slow", ...START, "cancel", "reopen", "arrive"], 10);
  expect(out).toMatchObject({ shown: L, bills: 1, ends: "closed" });
});

it("a copy sent before this release comes back with the cost it was sent with", async () => {
  const st = server();
  let ui = renderWithProviders(<VendorBillsPage />);
  let d = await opened();
  st.lose = 1;
  for (const step of [...START, "create"]) {
    await DO[step](d);
    await settled();
  }
  ui.unmount();
  const key = Object.keys(localStorage).find((k) => k.startsWith("routeflow:supplier-bill-draft"))!;
  const copy = JSON.parse(localStorage.getItem(key)!);
  delete copy.data.held;
  localStorage.setItem(key, JSON.stringify(copy));
  s1 = giving(last(10));
  ui = renderWithProviders(<VendorBillsPage />);
  d = await opened();
  expect(box(d, "cost").value).toBe(F);
  DO.create(d);
  await settled();
  expect([ending(d), st.saved.length]).toEqual(["closed", 1]);
});

it("the price is never written into the kept lines, nor the replaced cost", async () => {
  await walk([...START, "cancel"], 10);
  const copy = Object.entries({ ...localStorage }).find(([k]) => k.includes("supplier-bill-draft"));
  const { lines, held } = JSON.parse(copy![1] as string).data;
  expect(lines).toEqual([expect.objectContaining({ productId: "p12", unitCost: F })]);
  expect(JSON.stringify(lines)).not.toMatch(/fillCost|lastOn/);
  expect(held).toEqual({ "s1 p12": [last(10)] });
});

it("one read per supplier choice, and Create never waits for it", async () => {
  const reads = () => mockGet.mock.calls.filter((c) => c[0] === "/vendor-bills/last-prices").length;
  await walk([...START, "qty2", "scanBag", "s2", "s1"], 10);
  expect(reads()).toBe(3);
});

it("a filled bill with the lines of a bill scanned that day: asks once, Create anyway saves the same figures", async () => {
  const steps = [...START, "scanDay", "create"];
  expect(await walk(steps, 10)).toMatchObject({ shown: L, bills: 0, ends: "asks" });
  cleanup();
  localStorage.clear();
  mockPost.mockClear();
  const out = await walk([...steps, "anyway"], 10);
  expect(out).toMatchObject({ bills: 1, ends: "closed", items: [{ unitCost: 10 }] });
  const sent = mockPost.mock.calls.flatMap(([url, body]) => (url === "/vendor-bills" ? body : []));
  expect(sent.map((b) => !!b.allowDuplicate)).toEqual([false, true]);
  expect(sent[1].items).toEqual(sent[0].items);
});

it("the filled line sends what it replaced; a typed line beside it does not", async () => {
  const { items } = await walk([...START, "scanBag", "bagCost11"], 10);
  expect(items).toMatchObject([{ unitCost: 10, fillCost: 9.9996 }, { unitCost: 11 }]);
  expect(items[1]).not.toHaveProperty("fillCost");
});

it("the note, the subtotal and the total follow the price shown", async () => {
  server();
  s1 = giving(last(10));
  renderWithProviders(<VendorBillsPage />);
  const d = await opened();
  for (const step of [...START, "qty2"]) {
    await DO[step](d);
    await settled();
  }
  expect(box(d, "cost")).toHaveAccessibleDescription("Last billed Dec 3");
  expect(d).toHaveTextContent("Subtotal: $20.00");
  DO.cost11(d);
  expect(box(d, "cost")).not.toHaveAccessibleDescription();
  expect(d).toHaveTextContent("Subtotal: $22.00");
});

it("nothing to press or to hear: the Tab order is the same, and the note is no live region", async () => {
  const stops: string[][] = [];
  for (const rows of [[], [last(10)]]) {
    localStorage.clear();
    server();
    s1 = giving(...rows);
    const ui = renderWithProviders(<VendorBillsPage />);
    const d = await opened();
    for (const step of START) {
      await DO[step](d);
      await settled();
    }
    const all = d.querySelectorAll<HTMLElement>("input, select, textarea, button, a, [tabindex]");
    stops.push(
      [...all].map(
        (el) =>
          `${el.tagName}#${/^radix/.test(el.id) ? "" : el.id || el.textContent}#${el.tabIndex}`,
      ),
    );
    if (rows.length) {
      const note = within(d).getByText(NOTE);
      expect(note.closest("[aria-live], [role=status], [role=alert]")).toBeNull();
      // Its own row of the line's grid, so the fields of the row stay level.
      expect(note.parentElement).toBe(box(d, "cost").closest(".grid-cols-\\[1fr_72px_1fr_32px\\]"));
      expect(note).toHaveClass("col-start-3");
    }
    ui.unmount();
  }
  expect(stops[1]).toEqual(stops[0]);
});

it("the question about a box's cost stays, with or without a last price", async () => {
  const ask = /Check the bill: is/;
  for (const [rows, asks] of [
    [[], 1],
    [[last(0.85, 1)], 1],
  ] as const) {
    localStorage.clear();
    cola = product = { ...COLA, averageCost: "9.9", scanMatch: { levels: ["UNIT"] } };
    server();
    s1 = giving(...rows);
    const ui = renderWithProviders(<VendorBillsPage />);
    const d = await opened();
    for (const step of START) {
      await DO[step](d);
      await settled();
    }
    expect(within(d).queryAllByText(ask)).toHaveLength(asks);
    ui.unmount();
  }
});

it("an old answer is never the last price: not while it is read again, nor when that fails", async () => {
  server();
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 30000, retry: false } },
  });
  let end = (_ok: boolean) => {};
  s1 = giving(last(10));
  renderWithProviders(
    <QueryClientProvider client={client}>
      <VendorBillsPage />
    </QueryClientProvider>,
  );
  const next = async () => {
    const d = await opened();
    for (const step of START) {
      await DO[step](d);
      await settled();
    }
    return d;
  };
  let d = await next();
  expect(box(d, "cost").value).toBe(L);
  s1 = () =>
    new Promise((done, fail) => (end = (ok) => (ok ? done({ data: [last(11)] }) : fail("no"))));
  DO.create(d);
  await settled();
  d = await next();
  expect(box(d, "cost").value).toBe(F);
  end(false);
  await settled();
  DO.scanBag(d);
  await settled();
  await DO.cola(d);
  await settled();
  expect(box(d, "cost").value).toBe(F);
});

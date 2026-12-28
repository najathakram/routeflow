import * as React from "react";
import { act, render, screen, within, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderWithProviders } from "@/test-utils/render";
import VendorBillsPage from "./page";
import { DuplicateBillBanner } from "./_components/DuplicateBillBanner";

/**
 * W-3053: a New bill line shows and sends what this supplier last charged, beside the product's own cost. Every road runs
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
    const priced = (cost: (l: any) => unknown) =>
      body.items.map((l: any) => `${l.qty}@${Number(cost(l))}`).join();
    const [now, before] = [priced((l) => l.unitCost), priced((l) => l.fillCost ?? l.unitCost)];
    const like = !body.allowDuplicate && [now, before].includes("1@10");
    if (like && (now === before || body.billDate.startsWith(SCANNED)))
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
const DO: Record<string, (d: HTMLElement) => unknown> = {
  s1: (d) => set(within(d).getByLabelText("Supplier"), "s1"),
  s2: (d) => set(within(d).getByLabelText("Supplier"), "s2"),
  dates: (d) => d.querySelectorAll('input[type="date"]').forEach((el) => set(el, "2026-12-27")),
  scannedDay: (d) => set(within(d).getByLabelText(/^Bill Date/i), SCANNED),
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
  number: (d) => set(within(d).getByLabelText(/Supplier's invoice no/), "INV-7"),
  order: (d) => set(within(d).getByDisplayValue("No linked PO"), "po1"),
  unorder: (d) => set(within(d).getByDisplayValue("PO-1"), ""),
  pieces: press(/^\d+ pieces?,/),
  cases: press(/^\d+ cases?,/),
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

/** Walks the steps, then presses Create bill until the form closes or says something. */
async function walk(steps: string[], price: number | undefined) {
  const st = server();
  let arrive = () => {};
  s1 = price ? giving(last(price)) : giving();
  let ui = renderWithProviders(<VendorBillsPage />);
  let d = await opened();
  for (const step of steps) {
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
  }
  const shown = d.isConnected ? box(d, "cost").value : "";
  for (let n = 0; n < 3 && ending(d) === "open"; n++) {
    DO.create(d);
    await settled();
  }
  return { shown, bills: st.saved.length, ends: ending(d), items: st.saved[0]?.items };
}

const START = ["s1", "dates", "scan"];
const LOST = [...START, "lose", "create"];
const EARLY = ["dates", "scan", "s1"];
const EARLY_LOST = [...EARLY, "lose", "create"];
const TWO_LOST = [...EARLY, "add", "cola2", "lose", "create"];
const TYPED = [...START, "cost10", "create"];
const F = "9.9996";
const L = "10.0000";
/** Name, steps, the cost without a last price, the cost with 10.00, bills made, how it ends. */
const ROADS: [string, string[], string, string, number, string][] = [
  ["scan", START, F, L, 1, "closed"],
  ["scan twice", [...START, "scan"], F, L, 1, "closed"],
  ["picked by hand", ["s1", "dates", "cola"], F, L, 1, "closed"],
  ["line before the supplier", ["dates", "scan", "s1"], F, F, 1, "closed"],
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
  ["price read late", ["slow", "s1", "dates", "scan", "arrive"], F, F, 1, "closed"],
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
  ["kept, a dearer bill since", [...START, "dearer", "reload"], F, F, 1, "closed"],
  ["kept, that bill voided since", [...START, "voided", "reload"], F, F, 1, "closed"],
  ["kept", [...START, "reload"], F, F, 1, "closed"],
  ["kept, picked again", [...START, "reload", "cola"], F, L, 1, "closed"],
  ["kept, cost typed", [...START, "cost11", "reload"], "11", "11", 1, "closed"],
  ["refused, same product", [...START, "refuse", "create", "cola"], F, L, 1, "closed"],
  ["refused, supplier and back", [...START, "refuse", "create", "s2", "s1"], F, L, 1, "closed"],
  ["refused, qty", [...START, "refuse", "create", "qty2"], F, L, 1, "closed"],
  ["not sent, same product", [...EARLY, "cola"], F, L, 1, "closed"],
  ["early, lost, same product", [...EARLY_LOST, "cola"], F, F, 1, "closed"],
  ["early, lost, other product and back", [...EARLY_LOST, "bag", "cola"], F, F, 1, "closed"],
  ["early, lost, removed, scanned", [...EARLY_LOST, "add", "remove", "scan"], F, F, 1, "closed"],
  ["early, lost, reload, same product", [...EARLY_LOST, "reload", "cola"], F, F, 1, "closed"],
  ["early, lost, second tab, same", [...EARLY_LOST, "second tab", "cola"], F, F, 1, "closed"],
  ["early, lost, supplier and back", [...EARLY_LOST, "s2", "s1", "cola"], F, F, 1, "closed"],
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
  ["one product at two prices, lost, second again", [...TWO_LOST, "cola2"], F, F, 1, "closed"],
  ["the same, by another product", [...TWO_LOST, "bag2", "cola2"], F, F, 1, "closed"],
  ["the same, after a reload", [...TWO_LOST, "reload", "cola2"], F, F, 1, "closed"],
  ["the same, first line again", [...TWO_LOST, "cola"], F, F, 1, "closed"],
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

it("the same bill date as an equal scanned bill: a filled price asks before it saves", async () => {
  expect(await walk([...START, "scannedDay"], 10)).toMatchObject({ bills: 0, ends: "asks" });
  // Its own amount and date: the form shows 10.00.
  expect(screen.getByTestId("duplicate-banner")).toHaveTextContent(
    "Already recorded as BILL-0012 on Nov 27, 2026 for $9.50.",
  );
});

it("an earlier bill that is still a draft is named with its amount and date too", () => {
  const duplicate = {
    billNumber: "BILL-0012",
    totalOwed: 28.5,
    billDate: SCANNED,
    resumable: true,
  };
  render(<DuplicateBillBanner duplicate={duplicate as any} onCreateAnyway={jest.fn()} />);
  expect(screen.getByRole("alert")).toHaveTextContent("BILL-0012, $28.50 on Nov 27, 2026.");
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
  expect(box(d, "cost")).toHaveAccessibleDescription("Last bill, Dec 3");
  expect(d).toHaveTextContent("Subtotal: $20.00");
  DO.cost11(d);
  expect(box(d, "cost")).not.toHaveAccessibleDescription();
  expect(d).toHaveTextContent("Subtotal: $22.00");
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

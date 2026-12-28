import * as React from "react";
import { act, cleanup, screen, waitFor, within, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient } from "@tanstack/react-query";
import { renderWithProviders } from "@/test-utils/render";
import VendorBillsPage from "./page";

/**
 * W-3053: under a New bill line stands what this supplier last charged. Words only: every road and every Tab walk ends
 * the same with and without a last price, down to the bodies sent.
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
const last = (unitCost: number, packSize = 12, day = "12-03") => ({
  productId: "p12",
  packSize,
  unitCost,
  billedOn: `${YEAR}-${day}`,
});
const LAST = `Last price per case: 10.00 on Dec 3, ${YEAR}`;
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
  };
  mockPost.mockImplementation((url: string, body: any, cfg: any) => {
    if (url !== "/vendor-bills") return Promise.resolve({ data: {} });
    const key = cfg.headers["Idempotency-Key"];
    const sending = JSON.stringify(body);
    const refuse = (data: object) =>
      Promise.reject(Object.assign(new Error("x"), { response: { status: 409, data } }));
    const was = st.saved.findIndex((s) => s.key === key);
    if (was >= 0)
      return st.saved[was].body === sending
        ? Promise.resolve({ data: { id: `b${was}`, status: "DRAFT", replayed: true } })
        : refuse({ code: "VENDOR_BILL_KEY_CONFLICT", savedBillId: `b${was}` });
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
    if (url === "/products" && o?.params?.ids)
      return Promise.resolve({ data: { data: [COLA, BAG] } });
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
const pick = (p: typeof COLA) => async (d: HTMLElement) => {
  product = p;
  const search = within(d).getAllByPlaceholderText(/Search product/)[0];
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
  pack12: (d) => set(box(d, "pack"), "12"),
  pack24: (d) => set(box(d, "pack"), "24"),
  bagCost11: (d) => set(box(d, "cost", 1), "11"),
  qty2: (d) => set(box(d, "qty"), "2"),
  note: (d) => set(within(d).getByPlaceholderText(/Internal notes/), "two pallets"),
  order: (d) => set(within(d).getByDisplayValue("No linked PO"), "po1"),
  unorder: (d) => set(within(d).getByDisplayValue("PO-1"), ""),
  pieces: press(/^\d+ pieces?,/),
  cases: press(/^\d+ cases?,/),
  create: press("Create bill"),
  qty13: (d) => set(box(d, "qty"), "13"),
  add: press("Add Item"),
};
const ending = (d: HTMLElement) => {
  if (!d.isConnected) return "closed";
  if (/first try was saved/.test(d.textContent!)) return "says saved";
  return /Create anyway/.test(d.textContent!) ? "asks" : "open";
};

/** Every step, then Create until the form closes or says something. `seen`: the last price stood there on the way. */
async function walk(steps: string[], price?: number) {
  localStorage.clear();
  product = COLA;
  mockPost.mockClear();
  const st = server();
  let arrive = () => {};
  let seen = false;
  s1 = price ? giving(last(price)) : giving();
  let ui = renderWithProviders(<VendorBillsPage />);
  let d = await opened();
  for (const step of steps) {
    if (step === "lose") st.lose = 1;
    else if (step === "slow")
      s1 = () => new Promise((done) => (arrive = () => done({ data: price ? [last(price)] : [] })));
    else if (step === "arrive") arrive();
    else if (step === "reload") {
      ui.unmount();
      ui = renderWithProviders(<VendorBillsPage />);
      d = await opened();
    } else await DO[step](d);
    await settled();
    seen ||= within(d).queryAllByText(/^Last price per case: 10.00 on/).length > 0;
  }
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
  return { out, seen };
}

const START = ["s1", "dates", "scan"];
it.each<[string, string[]]>([
  ["line before the supplier, 13 of it", ["dates", "scan", "s1", "qty13"]],
  ["picked by hand, other supplier and back", ["s1", "dates", "cola", "s2", "s1"]],
  ["order and off again", [...START, "order", "unorder"]],
  ["cost typed beside a filled one", [...START, "scanBag", "bagCost11"]],
  ["pack 24, then 12", [...START, "pack24", "pack12"]],
  ["pieces and back", [...START, "pieces", "cases"]],
  ["other product and back", [...START, "bag", "cola"]],
  ["price read late", ["slow", "s1", "dates", "scan", "arrive"]],
  ["lost, reload, qty", [...START, "lose", "create", "reload", "qty2"]],
  ["scanned day, lost, note", [...START, "scannedDay", "lose", "create", "note"]],
])("ends as without a last price: %s", async (_road, steps) => {
  const without = await walk(steps);
  const withPrice = await walk(steps, 10);
  expect([without.seen, withPrice.seen]).toEqual([false, true]);
  expect(withPrice.out).toEqual(without.out);
});

const form = async (steps: string[], queryClient?: QueryClient) => {
  server();
  renderWithProviders(<VendorBillsPage />, { queryClient });
  const d = await opened();
  for (const step of steps) {
    await DO[step](d);
    await settled();
  }
  return d;
};
const bag = { ...last(12, 24), productId: "pB" };
const line = (qty: number, unitCost: number, packSize: number) => ({ qty, unitCost, packSize });

/** From line 1's cost box: type, press Tab so often, type on. The figures are what master sends. */
it.each<[string, string[], string, number, string, object[], string]>([
  ["one line, to Notes", ["qty2"], "11", 2, "two pallets", [line(2, 11, 12)], "two pallets"],
  ["two lines, to line 2's cost", ["scanBag"], "11", 6, "6", [line(1, 11, 12), line(1, 6, 24)], ""],
  [
    "two lines, to its pcs/case",
    ["scanBag"],
    "11",
    5,
    "20",
    [line(1, 11, 12), line(1, 12, 20)],
    "",
  ],
  ["two lines, 14.50", ["scanBag"], "11", 6, "14.5", [line(1, 11, 12), line(1, 14.5, 24)], ""],
])("Tab walk, %s", async (_name, steps, cost, tabs, then, items, notes) => {
  for (const rows of [[], [last(10), bag]]) {
    localStorage.clear();
    product = COLA;
    mockPost.mockClear();
    s1 = giving(...rows);
    const d = await form([...START, ...steps]);
    const said = within(d).queryAllByText(/^Last price/).length;
    const user = userEvent.setup();
    await user.clear(box(d, "cost"));
    await user.type(box(d, "cost"), cost);
    for (let n = 0; n < tabs; n++) await user.tab();
    await user.keyboard(then);
    DO.create(d);
    await waitFor(() => expect(d.isConnected).toBe(false));
    const body = mockPost.mock.calls.find((c) => c[0] === "/vendor-bills")![1];
    expect(body.items).toEqual(items.map((l) => expect.objectContaining(l)));
    expect(body.notes ?? "").toBe(notes);
    expect(said).toBe(rows.length && items.length);
    cleanup();
  }
});

it("Tab walk to an empty second line: the typed cost and the name both stay", async () => {
  s1 = giving(last(10));
  const d = await form([...START, "add"]);
  const user = userEvent.setup();
  await user.clear(box(d, "cost"));
  await user.type(box(d, "cost"), "11");
  for (let n = 0; n < 3; n++) await user.tab();
  await user.keyboard("Acme Bag");
  expect(box(d, "cost").value).toBe("11");
  expect(within(d).getAllByPlaceholderText(/Search product/)[1]).toHaveValue("Acme Bag");
});

it("the line comes late into its own space, belongs to the cost box, interrupts nothing", async () => {
  let arrive = () => {};
  s1 = () => new Promise((done) => (arrive = () => done({ data: [last(10)] })));
  const d = await form(START);
  const place = d.querySelector("#vb-last-price-0")!;
  expect(place).toBeEmptyDOMElement();
  expect(place).toHaveClass("h-4", "whitespace-nowrap");
  const before = d.querySelectorAll("*").length;
  arrive();
  await settled();
  expect(d.querySelectorAll("*")).toHaveLength(before);
  expect(d.querySelector("#vb-last-price-0")).toBe(place);
  expect(place.outerHTML).toBe(place.outerHTML.replace(/>.*</, `>${LAST}<`));
  expect(box(d, "cost")).toHaveAccessibleDescription(LAST);
  expect(place.closest("[aria-live], [role=status], [role=alert]")).toBeNull();
  expect(box(d, "cost").value).toBe("9.9996");
});

it.each(["fails", "is slow"])("an old answer is not shown when the next read %s", async (how) => {
  s1 = giving(last(10));
  // As the app keeps it: an answer outlives the form.
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
  });
  const d = await form(START, client);
  expect(within(d).getByText(LAST)).toBeInTheDocument();
  let arrive = () => {};
  s1 = () =>
    how === "fails"
      ? Promise.reject(new Error("x"))
      : new Promise((done) => (arrive = () => done({ data: [last(11, 12, "12-20")] })));
  DO.create(d);
  await waitFor(() => expect(d.isConnected).toBe(false));
  const again = await opened();
  for (const step of START) {
    await DO[step](again);
    await settled();
  }
  expect(box(again, "cost").value).toBe("9.9996");
  expect(within(again).queryByText(/^Last price/)).toBeNull();
  if (how === "is slow") {
    arrive();
    await settled();
    expect(within(again).getByText(`Last price per case: 11.00 on Dec 20, ${YEAR}`)).toBeVisible();
  }
  client.clear();
});

it("Create closes the form while the last price is still being read", async () => {
  s1 = () => new Promise(() => {});
  const d = await form([...START, "create"]);
  expect(d.isConnected).toBe(false);
});

it("a newer bill by the piece leaves the case line true, and is said on a line in pieces", async () => {
  s1 = giving(last(10), last(0.9, 1, "12-20"));
  const d = await form(START);
  expect(within(d).getByText(LAST)).toBeInTheDocument();
  await DO.pieces(d);
  expect(within(d).getByText(`Last price per piece: 0.90 on Dec 20, ${YEAR}`)).toBeInTheDocument();
});

it.each<[string, string[], number]>([
  ["an order linked", [...START, "order"], 10],
  ["another supplier", [...START, "s2"], 10],
  ["another case size", [...START, "pack24"], 10],
  ["40.00 against a box price of 15.00", START, 40],
])("no line: %s", async (_name, steps, price) => {
  s1 = giving(last(price));
  const d = await form(steps);
  expect(within(d).queryByText(/^Last price/)).toBeNull();
  expect(mockGet).toHaveBeenCalledWith("/vendor-bills/last-prices", expect.anything());
});

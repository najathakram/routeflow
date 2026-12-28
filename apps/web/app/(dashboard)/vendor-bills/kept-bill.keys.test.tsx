import * as React from "react";
import { screen, within, fireEvent, waitFor, renderWithProviders } from "@/test-utils/render";
import { OP_KEYS } from "@/lib/auth-keys";
import VendorBillsPage from "./page";
import { BILL_DRAFT } from "./_components/kept-bill";

/** W-2995 review cases (R-4812): one bill however it is retried, and a tab touches only its own kept copy. */

const mockPush = jest.fn();
let mockQuery = "tab=inventory";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams(mockQuery),
}));
let mockUser: { id: string; tenantSlug?: string | null } | null;
jest.mock("@/lib/auth", () => ({
  ...jest.requireActual("@/lib/auth"),
  getStoredUser: () => mockUser,
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
const mockPost = jest.fn();
let mockProduct: any;
let mockPrefs: any = {};
let mockGet: any;
let mockSuppliers: any[];
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (u: string) => mockGet(u),
    post: (...a: unknown[]) => mockPost(...a),
  },
}));
jest.mock("@/lib/api/users", () => ({
  ...jest.requireActual("@/lib/api/users"),
  usePreferences: () => ({ data: mockPrefs }),
  useSavePreferences: () => ({ mutate: jest.fn() }),
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({
    data: {
      data: [mockProduct],
    },
  }),
}));
jest.mock("@/lib/api/vendor-bills", () => ({
  ...jest.requireActual("@/lib/api/vendor-bills"),
  useVendorBills: () => ({
    data: { data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 1, needsMappingCount: 0 } },
    isLoading: false,
    isError: false,
  }),
  useBulkDeleteVendorBills: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
const mockPo = {
  id: "po1",
  poNumber: "PO-1",
  supplier: { id: "s1", name: "Acme Supply" },
  items: [],
};
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useSuppliers: () => ({
    data: mockSuppliers,
  }),
  usePurchaseOrders: () => ({ data: { data: [mockPo] } }),
  usePurchaseOrder: (id: string | null) => ({ data: id ? mockPo : undefined }),
}));

const saves = () => mockPost.mock.calls.filter((c) => c[0] === "/vendor-bills");
const answer = (bill: () => Promise<unknown>) =>
  mockPost.mockImplementation((url: string) =>
    url === "/vendor-bills" ? bill() : Promise.resolve({ data: { duplicate: null } }),
  );

beforeEach(() => {
  mockPrefs = {};
  mockGet = async (u: string) => ({ data: u === "/products/p1" ? mockProduct : {} });
  mockProduct = { id: "p1", name: "Acme Bag", unit: "piece", averageCost: "2.5", unitsPerBox: 1 };
  mockSuppliers = [
    { id: "s1", name: "Acme Supply" },
    { id: "s2", name: "Acme Wholesale", defaultTerms: "Net 30" },
  ];
  jest.clearAllMocks();
  localStorage.clear();
  mockQuery = "tab=inventory";
  mockUser = { id: "u1", tenantSlug: "acme" };
  answer(() => Promise.resolve({ data: { id: "b1" } }));
});

const dialogNow = () => screen.findByRole("dialog", { name: /New supplier bill/ });
async function open() {
  fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
  return dialogNow();
}
const close = async (d: HTMLElement) => {
  fireEvent.click(within(d).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: /New supplier/ })).toBeNull());
};
const supplier = (d: HTMLElement) => within(d).getAllByRole("combobox")[0] as HTMLSelectElement;
const numberBox = (d: HTMLElement) => within(d).getByLabelText(/Supplier's invoice no\./);
const set = (el: Element, value: string) => fireEvent.change(el, { target: { value } });

async function fill(d: HTMLElement) {
  set(supplier(d), "s2");
  set(numberBox(d), "INV-1");
  fireEvent.focus(within(d).getByPlaceholderText(/Search product/));
  fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Bag/ }));
  set(within(d).getByLabelText("Qty (piece)"), "8");
  set(within(d).getByLabelText("Pcs/case"), "6");
  set(within(d).getByLabelText("Case Cost ($)"), "15");
  fireEvent.click(within(d).getByRole("button", { name: /Add Item/ }));
  set(within(d).getAllByPlaceholderText(/Search product/)[1], "Discount");
  set(within(d).getAllByPlaceholderText("0.00")[1], "-2");
  set(within(d).getByPlaceholderText(/Internal notes/), "half");
}

async function create(d: HTMLElement) {
  const before = saves().length;
  fireEvent.click(within(d).getByRole("button", { name: "Create bill" }));
  await waitFor(() => expect(saves()).toHaveLength(before + 1));
}

const expectKept = (d: HTMLElement) => {
  expect(supplier(d).value).toBe("s2");
  expect(numberBox(d)).toHaveValue("INV-1");
  expect(within(d).getAllByLabelText("Pcs/case")[0]).toHaveValue(6);
  expect(within(d).getAllByPlaceholderText(/Search product/)[0]).toHaveValue("Acme Bag");
  expect(within(d).getAllByPlaceholderText(/Search product/)[1]).toHaveValue("Discount");
  expect(within(d).getAllByPlaceholderText("0.00")[1]).toHaveValue(-2);
  expect(within(d).getByPlaceholderText(/Internal notes/)).toHaveValue("half");
};

const expectBlank = (d: HTMLElement) => {
  expect(supplier(d).value).toBe("");
  expect(numberBox(d)).toHaveValue("");
  expect(within(d).getAllByPlaceholderText(/Search product/)).toHaveLength(1);
  expect(within(d).queryByRole("button", { name: "Start empty" })).toBeNull();
};

const other = (raw: string, data: object) => {
  const c = JSON.parse(raw);
  return { ...c, submitKey: "11111111-1111-4111-8111-111111111111", data: { ...c.data, ...data } };
};
/** The server's rule (create-replay.ts): same key+body replays, same key other body 409, new key saves. */
function server() {
  const byKey = new Map<string, { body: string; id: string }>();
  const bills: any[] = [];
  let lose = false;
  let refuse: any = null;
  mockPost.mockImplementation(async (url: string, body: any, cfg: any) => {
    if (url !== "/vendor-bills") return { data: { duplicate: null } };
    const key = cfg.headers["Idempotency-Key"];
    const hit = byKey.get(key);
    const err = (status: number, data: any) =>
      Object.assign(new Error("x"), { response: { status, data } });
    if (refuse) {
      const r = refuse;
      refuse = null;
      throw err(r.status, r.data);
    }
    if (hit) {
      if (hit.body !== JSON.stringify(body))
        throw err(409, { code: "VENDOR_BILL_KEY_CONFLICT", savedBillId: hit.id, message: "saved" });
      return { data: { id: hit.id, replayed: true, status: "RECEIVED" } };
    }
    const id = "b" + (bills.length + 1);
    byKey.set(key, { body: JSON.stringify(body), id });
    bills.push(body);
    if (lose) {
      lose = false;
      return new Promise(() => {});
    }
    return { data: { id } };
  });
  return { bills, loseNext: () => (lose = true), refuseNext: (r: any) => (refuse = r) };
}
const pressCreate = async (d: HTMLElement) => {
  await waitFor(() => expect(within(d).getByRole("button", { name: "Create bill" })).toBeEnabled());
  await create(d);
};

const KEY = "routeflow:supplier-bill-draft:v1:acme:u1";
const PREF_SUP = require("@routeflow/types").PREF.billLastSupplierId;
const DUP = {
  status: 409,
  data: {
    code: "DUPLICATE_VENDOR_BILL",
    duplicate: {
      billId: "b0",
      billNumber: "BILL-0",
      status: "DRAFT",
      resumable: true,
      totalOwed: 1,
      billDate: null,
      receivedDate: null,
      supplierName: null,
      itemCount: 1,
      matchedBy: "number",
      totalMatches: true,
    },
  },
};
const anyway = async (d: HTMLElement) => {
  const n = saves().length;
  await waitFor(() =>
    expect(within(d).getByRole("button", { name: "Create anyway" })).toBeEnabled(),
  );
  fireEvent.click(within(d).getByRole("button", { name: "Create anyway" }));
  await waitFor(() => expect(saves()).toHaveLength(n + 1));
};
const boxed = {
  id: "p1",
  name: "Acme Bag",
  unit: "case",
  averageCost: "2.5",
  unitsPerBox: 12,
  pricePerUnit: "60",
};
/** Pick a product sold by the case (pack 12 filled in) and type its case cost. */
async function typedCost(d: HTMLElement) {
  set(supplier(d), "s2");
  fireEvent.focus(within(d).getByPlaceholderText(/Search product/));
  fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Bag/ }));
  set(within(d).getByLabelText("Case Cost ($)"), "33");
}

describe("R-4812 round 2", () => {
  it("C1 a kept bill on a purchase order keeps it when the usual supplier is another", async () => {
    server();
    mockPrefs = { [PREF_SUP]: "s2" };
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    set(supplier(d), "s1");
    set(within(d).getByDisplayValue("No linked PO"), "po1");
    set(within(d).getByLabelText("Due date"), "2027-03-01");
    expect(JSON.parse(localStorage.getItem(KEY)!).data.po.id).toBe("po1");
    page.unmount();
    renderWithProviders(<VendorBillsPage />);
    d = await open();
    expect(supplier(d).value).toBe("s1");
    await pressCreate(d);
    expect(saves()[0][1].purchaseOrderId).toBe("po1");
  });

  it.each(["still loading", "failed"])(
    "C2 typed case cost, product read %s: never sent without its case size",
    async (how) => {
      server();
      mockProduct = boxed;
      const page = renderWithProviders(<VendorBillsPage />);
      let d = await open();
      await typedCost(d);
      page.unmount();
      mockGet = (u: string) =>
        u !== "/products/p1"
          ? Promise.resolve({ data: {} })
          : how === "failed"
            ? Promise.reject(new Error("offline"))
            : new Promise(() => {});
      renderWithProviders(<VendorBillsPage />);
      d = await open();
      await new Promise((r) => setTimeout(r, 50));
      fireEvent.click(within(d).getByRole("button", { name: "Create bill" }));
      await new Promise((r) => setTimeout(r, 200));
      for (const [, body] of saves())
        expect(body.items[0]).toMatchObject({ unitCost: 33, packSize: 12 });
    },
  );

  it("C4 a cost typed for a case of 12 is not sent as the cost of a case of 24", async () => {
    server();
    mockProduct = boxed;
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await typedCost(d);
    page.unmount();
    mockProduct = { ...boxed, unitsPerBox: 24 };
    renderWithProviders(<VendorBillsPage />);
    d = await open();
    await new Promise((r) => setTimeout(r, 100));
    await pressCreate(d);
    expect(saves()[0][1].items[0]).toMatchObject({ unitCost: 33, packSize: 12 });
  });

  it("C5 closed while saving, then saved: the next New bill does not offer it", async () => {
    server();
    const impl = mockPost.getMockImplementation()!;
    let go: any;
    mockPost.mockImplementation(async (...a: any[]) => {
      const r = await impl(...a);
      if (a[0] === "/vendor-bills") await new Promise((res) => (go = res));
      return r;
    });
    renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    await create(d);
    await waitFor(() => expect(go).toBeDefined());
    fireEvent.click(within(d).getByRole("button", { name: /close/i }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /New supplier/ })).toBeNull());
    go();
    await screen.findByText(/^Bill saved/);
    d = await open();
    expect(within(d).queryByText(/Kept from before/)).toBeNull();
    expect(numberBox(d)).toHaveValue("");
  });

  it("C6 the 'Create anyway' bill was removed since (410): one press sends it again and saves", async () => {
    const s = server();
    renderWithProviders(<VendorBillsPage />);
    const d = await open();
    await fill(d);
    s.refuseNext(DUP);
    await create(d);
    await within(d).findByRole("button", { name: "Create anyway" });
    const impl = mockPost.getMockImplementation()!;
    const gone = new Set<string>();
    mockPost.mockImplementation(async (...a: any[]) => {
      const key = a[2]?.headers?.["Idempotency-Key"];
      if (a[0] !== "/vendor-bills") return impl(...a);
      if (gone.size === 0) gone.add(key); // landed, answer lost, then deleted
      if (gone.has(key))
        throw Object.assign(new Error("x"), {
          response: { status: 410, data: { code: "VENDOR_BILL_REPLAY_TARGET_REMOVED" } },
        });
      return impl(...a);
    });
    // One press, two sends: the 410 and the resend.
    fireEvent.click(within(d).getByRole("button", { name: "Create anyway" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /New supplier/ })).toBeNull());
    expect(s.bills).toHaveLength(1);
  });

  it("C7 'Create anyway' lost answer and reload = one second bill, also after an earlier bill used Create anyway twice", async () => {
    const s = server();
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    s.refuseNext(DUP);
    await create(d);
    await within(d).findByRole("button", { name: "Create anyway" });
    // bill 1: anyway lands, network error, edited, conflict (counter goes up), anyway saves
    const impl = mockPost.getMockImplementation()!;
    let once = true;
    mockPost.mockImplementation(async (...a: any[]) => {
      const r = await impl(...a);
      if (a[0] === "/vendor-bills" && once) {
        once = false;
        throw new Error("Network Error");
      }
      return r;
    });
    await anyway(d);
    set(within(d).getByPlaceholderText(/Internal notes/), "edited");
    await anyway(d);
    await within(d).findByText(/first try was saved/);
    await anyway(d);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /New supplier/ })).toBeNull());
    mockPost.mockImplementation(impl);
    // bill 2 on the same page
    const before = s.bills.length;
    d = await open();
    await fill(d);
    s.refuseNext(DUP);
    await create(d);
    await within(d).findByRole("button", { name: "Create anyway" });
    s.loseNext();
    await anyway(d);
    await waitFor(() => expect(s.bills).toHaveLength(before + 1));
    page.unmount();
    renderWithProviders(<VendorBillsPage />);
    d = await open();
    s.refuseNext(DUP);
    await pressCreate(d);
    await within(d).findByRole("button", { name: "Create anyway" });
    await anyway(d);
    expect(s.bills).toHaveLength(before + 1);
  });

  it("C8 a bill saved in tab A, then another saved there: tab B does not bring the first back", async () => {
    server();
    const seed = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    seed.unmount();
    renderWithProviders(<VendorBillsPage />); // tab B shows the kept copy
    d = await open();
    expectKept(d);
    const k = JSON.parse(localStorage.getItem(KEY)!).submitKey;
    BILL_DRAFT.clear(KEY, k, true); // A saved it
    set(within(d).getByPlaceholderText(/Internal notes/), "b");
    expect(JSON.parse(localStorage.getItem(KEY)!).saved).toBe(true);
    BILL_DRAFT.clear(KEY, "k2", true); // A saved the next one
    set(within(d).getByPlaceholderText(/Internal notes/), "half");
    const now = JSON.parse(localStorage.getItem(KEY)!);
    expect([now.submitKey === k, now.data]).toEqual([false, undefined]);
  });

  it("D1 two tabs, same kept bill: Create anyway in each after a lost answer = 1 second bill", async () => {
    const s = server();
    const a = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    const before = localStorage.getItem(KEY)!; // what tab B opened with
    s.refuseNext(DUP);
    await create(d);
    await within(d).findByRole("button", { name: "Create anyway" });
    s.loseNext();
    await anyway(d);
    await waitFor(() => expect(s.bills).toHaveLength(1));
    const now = localStorage.getItem(KEY)!;
    a.unmount();
    localStorage.setItem(KEY, before);
    renderWithProviders(<VendorBillsPage />); // tab B
    d = await open();
    localStorage.setItem(KEY, now); // tab A's copy, with its key, is what is stored
    s.refuseNext(DUP);
    await pressCreate(d);
    await within(d).findByRole("button", { name: "Create anyway" });
    await anyway(d);
    expect(s.bills).toHaveLength(1);
  });

  const settle = () => new Promise((r) => setTimeout(r, 80));
  /** Every key already sent now answers 410: its bill was removed. */
  const removedNow = (s: ReturnType<typeof server>) => {
    const impl = mockPost.getMockImplementation()!;
    const dead = new Set(saves().map((c) => c[2].headers["Idempotency-Key"]));
    s.bills.length = 0;
    mockPost.mockImplementation(async (u: string, b: any, c: any) => {
      if (u === "/vendor-bills" && dead.has(c.headers["Idempotency-Key"]))
        throw Object.assign(new Error("x"), {
          response: { status: 410, data: { code: "VENDOR_BILL_REPLAY_TARGET_REMOVED" } },
        });
      return impl(u, b, c);
    });
  };

  it("G4 'Create anyway' answer lost, that bill then removed: one press saves", async () => {
    const s = server();
    renderWithProviders(<VendorBillsPage />);
    const d = await open();
    await fill(d);
    s.refuseNext(DUP);
    await pressCreate(d);
    await within(d).findByRole("button", { name: "Create anyway" });
    s.refuseNext({ status: 502, data: {} });
    await anyway(d);
    await settle();
    removedNow(s);
    fireEvent.click(within(d).getByRole("button", { name: "Create anyway" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /New supplier/ })).toBeNull());
    expect(s.bills).toHaveLength(1);
  });

  it("G6 lost answer in A, B told 'saved already', two days later: the bill is not offered", async () => {
    const s = server();
    const a = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    set(numberBox(d), "");
    const before = localStorage.getItem(KEY)!;
    s.loseNext();
    await pressCreate(d);
    const now = localStorage.getItem(KEY)!;
    a.unmount();
    localStorage.setItem(KEY, before);
    renderWithProviders(<VendorBillsPage />); // tab B
    d = await open();
    localStorage.setItem(KEY, now);
    set(within(d).getByPlaceholderText(/Internal notes/), "other");
    await pressCreate(d);
    await within(d).findByText(/first try was saved/);
    await close(d);
    const later = Date.now() + 48 * 3600 * 1000;
    const spy = jest.spyOn(Date, "now").mockImplementation(() => later);
    d = await open();
    await settle();
    expect(within(d).queryByRole("button", { name: "Start empty" })).toBeNull();
    spy.mockRestore();
  });
});

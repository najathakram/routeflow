import * as React from "react";
import { screen, within, fireEvent, waitFor, renderWithProviders } from "@/test-utils/render";
import { OP_KEYS } from "@/lib/auth-keys";
import VendorBillsPage from "./page";

/** W-2995 review cases (R-4813): what was on screen comes back, at once and as it was. */

const mockPush = jest.fn();
let mockPrefs: any = {};
let mockGet: any = null;
jest.mock("@/lib/api/users", () => ({
  ...jest.requireActual("@/lib/api/users"),
  usePreferences: () => ({ data: mockPrefs }),
}));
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
let mockSuppliers: any[];
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async (u: string) => {
      if (u.startsWith("/products/barcode/")) {
        const levels = [u.includes("UNIT") ? "UNIT" : "BOX"];
        return { data: { ...mockProduct, scanMatch: { levels } } };
      }
      if (mockGet && u === "/products/p1") return mockGet();
      return { data: u === "/products/p1" ? mockProduct : {} };
    }),
    post: (...a: unknown[]) => mockPost(...a),
  },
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
  usePurchaseOrders: (p?: any) => ({ data: { data: p?.supplierId === "s1" ? [mockPo] : [] } }),
  usePurchaseOrder: (id: string | null) => ({ data: id ? mockPo : undefined }),
}));

const saves = () => mockPost.mock.calls.filter((c) => c[0] === "/vendor-bills");
const answer = (bill: () => Promise<unknown>) =>
  mockPost.mockImplementation((url: string) =>
    url === "/vendor-bills" ? bill() : Promise.resolve({ data: { duplicate: null } }),
  );

beforeEach(() => {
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

const PREF_KEY = "bill.lastSupplierId";
const KEY = "routeflow:supplier-bill-draft:v1:acme:u1";
const box = (d: HTMLElement, l: string) => (within(d).getByLabelText(l) as HTMLInputElement).value;
const terms = (d: HTMLElement) =>
  within(d)
    .getAllByRole("combobox")
    .find((c) =>
      [...((c as HTMLSelectElement).options ?? [])].some((o) => o.value === "Net 30"),
    ) as HTMLSelectElement;
const po = (d: HTMLElement) =>
  within(d)
    .getAllByRole("combobox")
    .find((c) =>
      [...((c as HTMLSelectElement).options ?? [])].some((o) => o.text === "No linked PO"),
    ) as HTMLSelectElement;
const pick = async (d: HTMLElement) => {
  fireEvent.focus(within(d).getByPlaceholderText(/Search product/));
  fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Bag/ }));
};
const settle = () => new Promise((r) => setTimeout(r, 60));
describe("R-4813: coming back to a kept bill", () => {
  beforeEach(() => {
    mockPrefs = {};
    mockGet = null;
  });
  it("P4 stable supplier list: Start empty after a reload fills the usual terms", async () => {
    mockPrefs = { [PREF_KEY]: "s2" };
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    const fresh = [supplier(d).value, terms(d).value, box(d, "Due date")];
    expect(fresh[1]).toBe("Net 30");
    set(numberBox(d), "INV-1");
    page.unmount();
    renderWithProviders(<VendorBillsPage />);
    d = await open();
    fireEvent.click(within(d).getByRole("button", { name: "Start empty" }));
    await settle();
    expect([supplier(d).value, terms(d).value, box(d, "Due date")]).toEqual(fresh);
  });
  it("P8 closed with X while saving, the save lands: next New bill is empty", async () => {
    let land: any;
    answer(() => new Promise((r) => (land = r)));
    renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    await create(d);
    fireEvent.click(within(d).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /New supplier/ })).toBeNull());
    land({ data: { id: "b1" } });
    await screen.findByText(/^Bill saved/);
    await settle();
    d = await open();
    await settle();
    expect(numberBox(d)).toHaveValue("");
    expect(within(d).queryByRole("button", { name: "Start empty" })).toBeNull();
  });
  it("P9 the purchase order comes back, same page", async () => {
    renderWithProviders(<VendorBillsPage />);
    let d = await open();
    set(supplier(d), "s1");
    set(po(d), "po1");
    set(numberBox(d), "INV-1");
    await close(d);
    d = await open();
    await settle();
    expect(supplier(d).value).toBe("s1");
    expect(po(d).value).toBe("po1");
  });
  it("P9b the purchase order comes back after a reload, usual supplier another one", async () => {
    mockPrefs = { [PREF_KEY]: "s2" };
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    set(supplier(d), "s1");
    set(po(d), "po1");
    set(numberBox(d), "INV-1");
    page.unmount();
    renderWithProviders(<VendorBillsPage />);
    d = await open();
    await settle();
    expect(supplier(d).value).toBe("s1");
    expect(po(d).value).toBe("po1");
  });
  it("P9c control: after a reload with no usual supplier", async () => {
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    set(supplier(d), "s1");
    set(po(d), "po1");
    page.unmount();
    renderWithProviders(<VendorBillsPage />);
    d = await open();
    await settle();
    expect(po(d).value).toBe("po1");
  });
  it("P7 suppliers arrive late after a reload: terms and due date are the kept ones", async () => {
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    set(supplier(d), "s2");
    set(numberBox(d), "INV-1");
    const due = box(d, "Due date");
    expect(due).not.toBe("");
    page.unmount();
    const all = mockSuppliers;
    mockSuppliers = undefined as any;
    const p2 = renderWithProviders(<VendorBillsPage />);
    d = await open();
    mockSuppliers = all;
    set(numberBox(d), "INV-12");
    await settle();
    expect([terms(d).value, box(d, "Due date")]).toEqual(["Net 30", due]);
    p2.unmount();
  });
  it("P10 the product's cost moved, quantity changed after the return: the cost is the kept one", async () => {
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    set(supplier(d), "s2");
    await pick(d);
    const cost = (within(d).getByPlaceholderText("0.00") as HTMLInputElement).value;
    expect(cost).not.toBe("");
    page.unmount();
    mockProduct = { ...mockProduct, averageCost: "3" };
    renderWithProviders(<VendorBillsPage />);
    d = await open();
    set(within(d).getByLabelText(/^Qty/), "5");
    await settle();
    expect(within(d).getByPlaceholderText("0.00")).toHaveValue(Number(cost));
  });
  it("P11 refused by the server, finished next day: still there", async () => {
    answer(() =>
      Promise.reject(
        Object.assign(new Error("x"), { response: { status: 400, data: { message: "no" } } }),
      ),
    );
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    await create(d);
    await settle();
    page.unmount();
    const now = Date.now();
    const spy = jest.spyOn(Date, "now").mockReturnValue(now + 24 * 3600 * 1000);
    try {
      renderWithProviders(<VendorBillsPage />);
      d = await open();
      expect(numberBox(d)).toHaveValue("INV-1");
    } finally {
      spy.mockRestore();
    }
  });
  it("P13 typed again after Start empty, reopened: only the new typing", async () => {
    renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    await close(d);
    d = await open();
    expectKept(d);
    fireEvent.click(within(d).getByRole("button", { name: "Start empty" }));
    expectBlank(d);
    set(numberBox(d), "NEW");
    await close(d);
    d = await open();
    expect(numberBox(d)).toHaveValue("NEW");
    expect(within(d).getAllByPlaceholderText(/Search product/)).toHaveLength(1);
  });
});

const CASED = {
  id: "p1",
  name: "Acme Bag",
  unit: "case",
  averageCost: "2.5",
  unitsPerBox: 12,
  pricePerUnit: "60",
};
const line = (d: HTMLElement) => ({
  qty: (within(d).getByLabelText(/^Qty/) as HTMLInputElement).value,
  pack: (within(d).getByLabelText("Pcs/case") as HTMLInputElement).value,
  cost: (within(d).getByPlaceholderText("0.00") as HTMLInputElement).value,
});
const never = () => new Promise(() => {});
describe("round 3", () => {
  beforeEach(() => {
    mockPrefs = {};
    mockGet = null;
    mockProduct = CASED;
  });
  const start = async () => {
    const page = renderWithProviders(<VendorBillsPage />);
    const d = await open();
    set(supplier(d), "s2");
    await pick(d);
    set(within(d).getByLabelText(/^Qty/), "2");
    return { page, d, was: line(d) };
  };
  it("Q0 control: a filled case line comes back as a case line", async () => {
    const { page, was } = await start();
    page.unmount();
    renderWithProviders(<VendorBillsPage />);
    const d = await open();
    await settle();
    expect(line(d)).toEqual(was);
  });
  it("Q1 reopened and left before the product answers, then reopened: still a case line", async () => {
    const { page, was } = await start();
    page.unmount();
    mockGet = never;
    const p2 = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await settle();
    p2.unmount();
    mockGet = null;
    renderWithProviders(<VendorBillsPage />);
    d = await open();
    await settle();
    if (saves().length === 0) await create(d);
    expect(line(d)).toEqual(was);
  });
  it("Q1b same page: Cancel before the product answers", async () => {
    const { was, d: d0 } = await start();
    await close(d0);
    mockGet = never;
    let d = await open();
    await close(d);
    mockGet = null;
    d = await open();
    await settle();
    expect(line(d)).toEqual(was);
  });
  it("Q2 the product request fails: what the line shows, and what is sent after typing the cost", async () => {
    const { page, was } = await start();
    page.unmount();
    mockGet = () => Promise.reject(new Error("Network Error"));
    renderWithProviders(<VendorBillsPage />);
    const d = await open();
    await settle();
    set(within(d).getByPlaceholderText("0.00"), was.cost);
    await create(d);
    expect(saves()[0][1].items[0].packSize).toBe(12);
  });
  it("Q3 closed with X, then the server refuses: still there", async () => {
    let no: any;
    answer(() => new Promise((_, r) => (no = r)));
    const { d: d0 } = await start();
    set(numberBox(d0), "INV-1");
    await create(d0);
    fireEvent.click(within(d0).getByRole("button", { name: "Close" }));
    no(Object.assign(new Error("x"), { response: { status: 400, data: { message: "no" } } }));
    await settle();
    const d = await open();
    await settle();
    expect(numberBox(d)).toHaveValue("INV-1");
  });
  it("Q4 the kept order is not in the list: stays picked, refused, can be taken off and saved", async () => {
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    set(supplier(d), "s1");
    set(po(d), "po1");
    await pick(d);
    set(within(d).getByLabelText("Due date"), "2027-02-01");
    const stored = JSON.parse(localStorage.getItem(KEY)!);
    stored.data.po = { ...stored.data.po, id: "po9", poNumber: "PO-9" };
    page.unmount();
    localStorage.setItem(KEY, JSON.stringify(stored));
    renderWithProviders(<VendorBillsPage />);
    d = await open();
    await settle();
    expect(po(d).value).toBe("po9");
    answer(() =>
      Promise.reject(
        Object.assign(new Error("x"), {
          response: { status: 404, data: { message: "Purchase order not found" } },
        }),
      ),
    );
    await create(d);
    await screen.findByText(/Purchase order not found/);
    set(po(d), "");
    answer(() => Promise.resolve({ data: { id: "b1" } }));
    await waitFor(() =>
      expect(within(d).getByRole("button", { name: "Create bill" })).toBeEnabled(),
    );
    await create(d);
    await screen.findByText(/^Bill saved/);
    expect(saves()[1][1].purchaseOrderId).toBeUndefined();
  });
  it("Q5 after an X-closed save, the next bill goes under another key", async () => {
    let land: any;
    answer(() => new Promise((r) => (land = r)));
    const { d: d0 } = await start();
    await create(d0);
    fireEvent.click(within(d0).getByRole("button", { name: "Close" }));
    land({ data: { id: "b1" } });
    await screen.findByText(/^Bill saved/);
    answer(() => Promise.resolve({ data: { id: "b2" } }));
    const d = await open();
    set(supplier(d), "s2");
    await pick(d);
    await create(d);
    const [a, b] = saves().map((c) => c[2].headers["Idempotency-Key"]);
    expect(b).not.toBe(a);
  });
});

/** R-4813 round 4 and R-4812 D7: nothing on a kept bill changes by itself. */
describe("round 4", () => {
  beforeEach(() => {
    mockPrefs = {};
    mockGet = null;
    mockProduct = CASED;
  });
  const scan = async (d: HTMLElement, code: string) => {
    const at = within(d).getByPlaceholderText(/Scan barcode/);
    set(at, code);
    fireEvent.keyDown(at, { key: "Enter" });
    await settle();
  };
  const figures = (d: HTMLElement) =>
    [...d.querySelectorAll<HTMLInputElement>("input[type=number]")].map((e) => e.value);
  const reload = async (page: { unmount: () => void }) => {
    page.unmount();
    const next = renderWithProviders(<VendorBillsPage />);
    const d = await open();
    await settle();
    return { page: next, d };
  };

  it.each([
    ["at a new cost", { averageCost: "3" }],
    ["no longer sold by the case", { unit: "piece", unitsPerBox: 1 }],
    ["at 24 to a case", { unitsPerBox: 24, pricePerUnit: "150" }],
  ])("R1 a case line and a piece line, the product now %s: unchanged", async (_, change) => {
    const first = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    set(supplier(d), "s2");
    for (const code of ["CASE-1", "CASE-1", "UNIT-1"]) await scan(d, code);
    const was = figures(d);
    mockProduct = { ...CASED, ...change };
    const one = await reload(first);
    const two = await reload(one.page);
    d = two.d;
    expect(figures(d)).toEqual(was);
    await create(d);
    expect(saves()[0][1].items.map((i: any) => [i.qty, i.packSize, i.unitCost])).toEqual([
      [2, 12, 30],
      [1, undefined, 2.5],
    ]);
  });

  it("R30 the supplier's terms changed since: the kept terms and due date stay", async () => {
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    set(supplier(d), "s2");
    await pick(d);
    const was = [terms(d).value, box(d, "Due date")];
    mockSuppliers = [mockSuppliers[0], { ...mockSuppliers[1], defaultTerms: "Net 15" }];
    ({ d } = await reload(page));
    expect([terms(d).value, box(d, "Due date")]).toEqual(was);
  });

  it("R14 lost answer, the cost moved, Create again: one bill, said as saved", async () => {
    const s = server();
    s.loseNext();
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    set(supplier(d), "s2");
    await pick(d);
    await create(d);
    mockProduct = { ...CASED, averageCost: "3" };
    ({ d } = await reload(page));
    await pressCreate(d);
    await screen.findByText(/^Bill saved/);
    expect(s.bills).toHaveLength(1);
    expect(screen.queryByText(/weren't saved/)).toBeNull();
  });

  /** Tab B holds the form as it was before tab A saved it; the server has since forgotten the key. */
  async function savedElsewhere() {
    mockProduct = { id: "p1", name: "Acme Bag", unit: "piece", unitsPerBox: 1, averageCost: "2.5" };
    const s = server();
    const a = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    const before = localStorage.getItem(KEY)!;
    await pressCreate(d);
    await screen.findByText(/^Bill saved/);
    const after = localStorage.getItem(KEY)!;
    a.unmount();
    localStorage.setItem(KEY, before);
    renderWithProviders(<VendorBillsPage />);
    d = await open();
    localStorage.setItem(KEY, after);
    return { s, d };
  }

  it("D7 saved in another tab, unchanged here: said as saved, with View bill, not sent again", async () => {
    const { d } = await savedElsewhere();
    const sends = saves().length;
    fireEvent.click(within(d).getByRole("button", { name: "Create bill" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /New supplier/ })).toBeNull());
    expect(saves()).toHaveLength(sends);
    fireEvent.click(screen.getAllByRole("button", { name: "View bill" }).at(-1)!);
    expect(mockPush).toHaveBeenLastCalledWith("/vendor-bills/b1");
  });

  it("D7 saved in another tab, changed here: the saved-already notice, and Create anyway", async () => {
    const { s, d } = await savedElsewhere();
    set(numberBox(d), "INV-2");
    fireEvent.click(within(d).getByRole("button", { name: "Create bill" }));
    await within(d).findByRole("link", { name: "Open the saved bill" });
    expect(s.bills).toHaveLength(1);
    fireEvent.click(within(d).getByRole("button", { name: "Create anyway" }));
    await waitFor(() => expect(s.bills).toHaveLength(2));
    expect(s.bills[1].supplierInvoiceNumber).toBe("INV-2");
  });

  it("typed the same again after a saved bill and Start empty: kept again", async () => {
    renderWithProviders(<VendorBillsPage />);
    let d = await open();
    set(numberBox(d), "A");
    set(supplier(d), "s2");
    await pick(d);
    await create(d);
    await screen.findByText(/^Bill saved/);
    d = await open();
    set(numberBox(d), "B");
    await close(d);
    d = await open();
    fireEvent.click(within(d).getByRole("button", { name: "Start empty" }));
    set(numberBox(d), "B");
    await close(d);
    d = await open();
    expect(numberBox(d)).toHaveValue("B");
  });

  it("an older tab does not write over newer typing", async () => {
    mockProduct = { id: "p1", name: "Acme Bag", unit: "piece", unitsPerBox: 1, averageCost: "2.5" };
    renderWithProviders(<VendorBillsPage />);
    const d = await open();
    await fill(d);
    const newer = JSON.parse(localStorage.getItem(KEY)!);
    newer.data.invoiceNumber = "INV-NEWER";
    localStorage.setItem(KEY, JSON.stringify(newer));
    fireEvent(window, new Event("pagehide"));
    await close(d);
    expect(JSON.parse(localStorage.getItem(KEY)!).data.invoiceNumber).toBe("INV-NEWER");
  });
});

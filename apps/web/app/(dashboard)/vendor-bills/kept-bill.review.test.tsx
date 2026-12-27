import * as React from "react";
import { screen, within, fireEvent, waitFor, renderWithProviders } from "@/test-utils/render";
import { OP_KEYS } from "@/lib/auth-keys";
import VendorBillsPage from "./page";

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
let mockSuppliers: any[];
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async (u: string) => ({ data: u === "/products/p1" ? mockProduct : {} })),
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
  usePurchaseOrders: () => ({ data: { data: [mockPo] } }),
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

describe("R-4812 seat A", () => {
  it("T0 control (master's protection): lost answer (network), same open form, edited, Create twice = 1 bill", async () => {
    const s = server();
    renderWithProviders(<VendorBillsPage />);
    const d = await open();
    await fill(d);
    // landed, answer lost as a network error
    const impl = mockPost.getMockImplementation()!;
    mockPost.mockImplementation(async (...a: any[]) => {
      const r = await impl(...a);
      if (a[0] === "/vendor-bills") {
        mockPost.mockImplementation(impl);
        throw new Error("Network Error");
      }
      return r;
    });
    await create(d);
    set(within(d).getByPlaceholderText(/Internal notes/), "edited");
    await pressCreate(d);
    await screen.findByText(/first try was saved/);
    await pressCreate(d);
    expect(s.bills).toHaveLength(1);
  });

  it("T1 landed save, reload, edit, Create, Create = still 1 bill", async () => {
    const s = server();
    s.loseNext();
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    await create(d);
    page.unmount();
    renderWithProviders(<VendorBillsPage />);
    d = await open();
    set(within(d).getByPlaceholderText(/Internal notes/), "edited");
    await pressCreate(d);
    await screen.findByText(/first try was saved/);
    await pressCreate(d);
    expect(s.bills).toHaveLength(1);
  });

  it("T1b landed save, reload, nothing edited, one 429, Create again = still 1 bill", async () => {
    const s = server();
    s.loseNext();
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    await create(d);
    page.unmount();
    renderWithProviders(<VendorBillsPage />);
    d = await open();
    s.refuseNext({ status: 429, data: { message: "Too many" } });
    await pressCreate(d);
    await pressCreate(d);
    expect(s.bills).toHaveLength(1);
  });

  it("T2 two tabs show the same kept bill; both press Create = 1 bill", async () => {
    const s = server();
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    page.unmount();
    const a = renderWithProviders(<VendorBillsPage />);
    const da = await open();
    expectKept(da);
    a.unmount(); // stands for the tab in the background: its kept copy was read before the save
    const kept = localStorage.getItem("routeflow:supplier-bill-draft:v1:acme:u1")!;
    const b = renderWithProviders(<VendorBillsPage />);
    const db = await open();
    await pressCreate(db);
    await waitFor(() =>
      expect(localStorage.getItem("routeflow:supplier-bill-draft:v1:acme:u1")).toContain(
        '"saved":true',
      ),
    );
    b.unmount();
    localStorage.setItem("routeflow:supplier-bill-draft:v1:acme:u1", kept);
    renderWithProviders(<VendorBillsPage />);
    d = await open();
    await pressCreate(d);
    expect(s.bills).toHaveLength(1);
  });

  it("T3 saving bill X in one tab keeps the other tab's later kept bill Y", async () => {
    server();
    renderWithProviders(<VendorBillsPage />);
    const d = await open();
    await fill(d);
    const key = "routeflow:supplier-bill-draft:v1:acme:u1";
    const y = JSON.stringify(
      other(localStorage.getItem(key)!, { invoiceNumber: "Y-1", notes: "other bill" }),
    );
    const y2 = y.replace(/"submitKey":"[^"]+"/, '"submitKey":"other-tab-key"');
    localStorage.setItem(key, y2); // the other tab typed Y and closed
    await pressCreate(d);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /New supplier/ })).toBeNull());
    expect(JSON.parse(localStorage.getItem(key) ?? "null")?.data?.invoiceNumber).toBe("Y-1");
  });

  it("T4 bill Y kept by the other tab is not told it was already saved", async () => {
    const s = server();
    s.loseNext();
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    const key = "routeflow:supplier-bill-draft:v1:acme:u1";
    localStorage.setItem(
      key,
      JSON.stringify(other(localStorage.getItem(key)!, { invoiceNumber: "Y-1" })),
    );
    await pressCreate(d); // X lands, answer lost, reload
    page.unmount();
    renderWithProviders(<VendorBillsPage />);
    d = await open();
    expect(numberBox(d)).toHaveValue("Y-1");
    await pressCreate(d);
    await waitFor(() =>
      expect(
        screen.queryByText(/first try was saved/) ?? screen.queryByText(/^Bill saved/),
      ).not.toBeNull(),
    );
    expect(screen.queryByText(/first try was saved/)).toBeNull();
    expect(s.bills).toHaveLength(2);
  });

  it("T5 a filled (never typed) cost, pack and terms come back as they were, not as the product and supplier are now", async () => {
    server();
    mockProduct = {
      id: "p1",
      name: "Acme Bag",
      unit: "case",
      averageCost: "2.5",
      unitsPerBox: 12,
      pricePerUnit: "60",
    };
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    set(supplier(d), "s2");
    fireEvent.focus(within(d).getByPlaceholderText(/Search product/));
    fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Bag/ }));
    await close(d);
    page.unmount();
    mockProduct = { ...mockProduct, averageCost: "3", unitsPerBox: 24, pricePerUnit: "150" };
    mockSuppliers = [mockSuppliers[0], { ...mockSuppliers[1], defaultTerms: "Net 15" }];
    renderWithProviders(<VendorBillsPage />);
    d = await open();
    await pressCreate(d);
    const { items, termsLabel } = saves()[0][1];
    expect({ ...items[0], termsLabel }).toMatchObject({
      packSize: 12,
      unitCost: 30,
      termsLabel: "Net 30",
    });
  });

  it("T6 'Create anyway' landed, reload, Create anyway = 1 second bill", async () => {
    const s = server();
    const dup = {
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
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    s.refuseNext(dup);
    await create(d);
    s.loseNext();
    fireEvent.click(await within(d).findByRole("button", { name: "Create anyway" }));
    await waitFor(() => expect(s.bills).toHaveLength(1));
    page.unmount();
    renderWithProviders(<VendorBillsPage />);
    d = await open();
    s.refuseNext(dup);
    await pressCreate(d);
    fireEvent.click(await within(d).findByRole("button", { name: "Create anyway" }));
    await waitFor(() => expect(saves()).toHaveLength(4));
    expect(s.bills).toHaveLength(1);
  });

  it("T7 a supplier deleted since: the form says to pick one", async () => {
    server();
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    page.unmount();
    mockSuppliers = [mockSuppliers[0]];
    renderWithProviders(<VendorBillsPage />);
    d = await open();
    fireEvent.click(within(d).getByRole("button", { name: "Create bill" }));
    expect(await within(d).findByText("Select a supplier.")).toBeInTheDocument();
  });

  it("T8 replay of a bill already received does not say stock is still to come", async () => {
    const s = server();
    s.loseNext();
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    await create(d);
    page.unmount(); // then the bill is found in the list and received
    renderWithProviders(<VendorBillsPage />);
    d = await open();
    await pressCreate(d);
    const toast = await screen.findByText(/^Bill saved/);
    expect(toast.textContent).not.toMatch(/Stock goes up when you mark it received/);
  });

  it("T9 a bill with no product on any line does not promise stock", async () => {
    server();
    renderWithProviders(<VendorBillsPage />);
    const d = await open();
    set(supplier(d), "s2");
    set(within(d).getByPlaceholderText(/Search product/), "Freight");
    set(within(d).getByPlaceholderText("0.00"), "40");
    await create(d);
    const toast = await screen.findByText(/^Bill saved/);
    expect(toast.textContent).not.toMatch(/Stock goes up/);
  });
});

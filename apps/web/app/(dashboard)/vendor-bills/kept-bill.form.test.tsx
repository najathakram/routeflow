import * as React from "react";
import { act, screen, within, fireEvent, waitFor, renderWithProviders } from "@/test-utils/render";
import { OP_KEYS } from "@/lib/auth-keys";
import VendorBillsPage from "./page";

/** W-2995 review cases (R-4813): the kept bill comes back as the form it was. */

const mockPush = jest.fn();
let mockPrefs: Record<string, string> = {};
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
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async () => ({ data: {} })),
    post: (...a: unknown[]) => mockPost(...a),
  },
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({
    data: {
      data: [{ id: "p1", name: "Acme Bag", unit: "piece", averageCost: "2.5", unitsPerBox: 1 }],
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
    data: [
      { id: "s1", name: "Acme Supply" },
      { id: "s2", name: "Acme Wholesale", defaultTerms: "Net 30" },
    ],
  }),
  usePurchaseOrders: (p?: { supplierId?: string }) => ({
    data: { data: p?.supplierId === "s1" ? [mockPo] : [] },
  }),
  usePurchaseOrder: (id: string | null) => ({ data: id ? mockPo : undefined }),
}));

const saves = () => mockPost.mock.calls.filter((c) => c[0] === "/vendor-bills");
const answer = (bill: () => Promise<unknown>) =>
  mockPost.mockImplementation((url: string) =>
    url === "/vendor-bills" ? bill() : Promise.resolve({ data: { duplicate: null } }),
  );

beforeEach(() => {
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

const values = (d: HTMLElement) => ({
  bill: (within(d).getByLabelText("Bill date") as HTMLInputElement).value,
  due: (within(d).getByLabelText("Due date") as HTMLInputElement).value,
  terms: within(d)
    .getAllByRole("combobox")
    .find(
      (c) =>
        (c as HTMLSelectElement).options &&
        [...(c as HTMLSelectElement).options].some((o) => o.value === "Net 30"),
    ) as HTMLSelectElement,
});
describe("R-4813 seat B probes", () => {
  beforeEach(() => {
    mockPrefs = {};
  });

  it("P1 the due date on screen comes back when Terms was set back to none", async () => {
    renderWithProviders(<VendorBillsPage />);
    let d = await open();
    set(supplier(d), "s2");
    set(numberBox(d), "INV-1");
    expect(values(d).terms.value).toBe("Net 30");
    set(values(d).terms, "");
    const due = values(d).due;
    expect(due).not.toBe("");
    await close(d);
    d = await open();
    expect(values(d).due).toBe(due);
  });

  it("P2 after a restore, another supplier is not offered the first one's purchase order", async () => {
    renderWithProviders(<VendorBillsPage />);
    let d = await open();
    set(supplier(d), "s1");
    set(within(d).getByDisplayValue("No linked PO"), "po1");
    set(supplier(d), "s2");
    expect(within(d).queryByRole("option", { name: "PO-1" })).toBeNull(); // before closing
    set(supplier(d), "s1");
    set(within(d).getByDisplayValue("No linked PO"), "po1");
    await close(d);
    d = await open();
    set(supplier(d), "s2");
    expect(within(d).queryByRole("option", { name: "PO-1" })).toBeNull();
  });

  it("P3 the access token ran out while the page was idle: the kept bill still comes back", async () => {
    const tok = (exp: number) =>
      `x.${btoa(JSON.stringify({ sub: "u1", tenantSlug: "acme", exp }))}.y`;
    const real = jest.requireActual("@/lib/auth").getStoredUser;
    localStorage.setItem(OP_KEYS.accessToken, tok(Date.now() / 1000 + 900));
    mockUser = real();
    renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    await close(d);
    localStorage.setItem(OP_KEYS.accessToken, tok(Date.now() / 1000 - 1)); // 15 minutes later, no request yet
    mockUser = real();
    d = await open();
    expectKept(d);
  });

  it("P4 Start empty gives the same form as a new bill (usual supplier's terms)", async () => {
    mockPrefs = { [require("@routeflow/types").PREF.billLastSupplierId]: "s2" };
    let page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    const fresh = [supplier(d).value, values(d).terms.value, values(d).due];
    expect(fresh[1]).toBe("Net 30");
    set(numberBox(d), "INV-1");
    page.unmount();
    page = renderWithProviders(<VendorBillsPage />);
    d = await open();
    fireEvent.click(within(d).getByRole("button", { name: "Start empty" }));
    expect([supplier(d).value, values(d).terms.value, values(d).due]).toEqual(fresh);
  });

  it("P5 two tabs: saving one bill leaves the other tab's kept bill", async () => {
    renderWithProviders(<VendorBillsPage />);
    const d = await open();
    await fill(d);
    const key = "routeflow:supplier-bill-draft:v1:acme:u1";
    const mine = JSON.parse(localStorage.getItem(key)!);
    const other = {
      ...mine,
      submitKey: "11111111-1111-4111-8111-111111111111",
      data: { ...mine.data, invoiceNumber: "OTHER-TAB" },
    };
    localStorage.setItem(key, JSON.stringify(other));
    await create(d);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /New supplier/ })).toBeNull());
    expect(JSON.parse(localStorage.getItem(key) ?? "null")?.data?.invoiceNumber).toBe("OTHER-TAB");
  });

  it("P6 a bill with only typed lines (no product) does not promise stock", async () => {
    renderWithProviders(<VendorBillsPage />);
    const d = await open();
    set(supplier(d), "s2");
    set(within(d).getByPlaceholderText(/Search product/), "Freight");
    set(within(d).getByPlaceholderText("0.00"), "40");
    await create(d);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /New supplier/ })).toBeNull());
    expect(saves()[0][1].items[0].productId).toBeUndefined();
    expect(screen.queryByText(/Stock goes up/)).toBeNull();
  });
});

describe("the scan box belongs to one form (W-3341)", () => {
  const get = jest.requireMock("@/lib/api-client").apiClient.get as jest.Mock;
  const BAG = { id: "p1", name: "Acme Bag", unit: "piece", averageCost: "2.5", unitsPerBox: 1 };
  const scan = (d: HTMLElement, code: string) => {
    // as a scanner does it: behind whatever the box still holds
    const box = within(d).getByPlaceholderText<HTMLInputElement>(/Scan barcode/);
    set(box, box.value + code);
    fireEvent.keyDown(box, { key: "Enter" });
  };
  const products = (d: HTMLElement) =>
    within(d)
      .getAllByPlaceholderText<HTMLInputElement>(/Search product/)
      .map((i) => i.value);
  afterEach(() => get.mockImplementation(async () => ({ data: {} })));

  it("a code answered after the window was closed and opened again is not on the new bill", async () => {
    mockUser = null; // nothing is kept: the second bill starts empty
    let found!: () => void;
    get.mockImplementation((url: string) =>
      url === "/products/barcode/BAG-1"
        ? new Promise((resolve) => (found = () => resolve({ data: BAG })))
        : Promise.resolve({ data: {} }),
    );
    renderWithProviders(<VendorBillsPage />);
    let d = await open();
    scan(d, "BAG-1");
    await close(d);
    d = await open();
    await act(async () => found());
    expect(products(d)).toEqual([""]);
  });

  it("an answer after 7 seconds still adds the product", async () => {
    // As axios: a deadline, if one is set, ends the request first.
    get.mockImplementation((url: string, opts?: { timeout?: number }) =>
      url === "/products/barcode/BAG-1"
        ? new Promise((resolve, reject) => {
            setTimeout(() => resolve({ data: BAG }), 7_000);
            if (opts?.timeout) setTimeout(() => reject(new Error("timeout")), opts.timeout);
          })
        : Promise.resolve({ data: {} }),
    );
    renderWithProviders(<VendorBillsPage />);
    const d = await open();
    jest.useFakeTimers();
    try {
      scan(d, "BAG-1");
      await act(() => jest.advanceTimersByTimeAsync(7_100));
    } finally {
      jest.useRealTimers();
    }
    expect(products(d)).toEqual(["Acme Bag"]);
  });

  it("Add on a near product empties the box, so the next scan is read whole", async () => {
    const CRATE = { ...BAG, id: "p2", name: "Acme Crate" };
    get.mockImplementation((url: string) => {
      if (url === "/products/barcode/CASE") return Promise.resolve({ data: CRATE });
      if (url.startsWith("/products/barcode/"))
        return Promise.reject({ response: { status: 404 } });
      return Promise.resolve({ data: url === "/products" ? { data: [BAG] } : {} });
    });
    renderWithProviders(<VendorBillsPage />);
    const d = await open();
    scan(d, "NO-SUCH");
    await within(d).findByText("Did you mean Acme Bag?");
    set(within(d).getByPlaceholderText(/Scan barcode/), "12");
    fireEvent.click(within(d).getByRole("button", { name: "Add" }));
    scan(d, "CASE");
    await waitFor(() => expect(products(d)).toEqual(["Acme Bag", "Acme Crate"]));
  });

  it("Start empty takes an open offer away", async () => {
    get.mockImplementation((url: string) =>
      url.startsWith("/products/barcode/")
        ? Promise.reject({ response: { status: 404 } })
        : Promise.resolve({ data: url === "/products" ? { data: [BAG] } : {} }),
    );
    const page = renderWithProviders(<VendorBillsPage />);
    set(numberBox(await open()), "INV-1");
    page.unmount();
    renderWithProviders(<VendorBillsPage />);
    const d = await open();
    scan(d, "BAG");
    await within(d).findByText("Did you mean Acme Bag?");
    fireEvent.click(within(d).getByRole("button", { name: "Start empty" }));
    expect(within(d).queryByText("Did you mean Acme Bag?")).toBeNull();
    expect(products(d)).toEqual([""]);
  });
});

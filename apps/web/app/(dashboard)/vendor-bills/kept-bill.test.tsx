import * as React from "react";
import { screen, within, fireEvent, waitFor, renderWithProviders } from "@/test-utils/render";
import { clearImpersonation, setImpersonation } from "@/lib/impersonation";
import VendorBillsPage from "./page";

/** W-2995: a half-filled New supplier bill is kept. W-3048: after Create bill, say stock isn't in yet. */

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
  usePurchaseOrders: () => ({ data: { data: [mockPo] } }),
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

describe("New supplier bill keeps what was typed (W-2995)", () => {
  it("after close and after a reload everything is there, and sends the same request", async () => {
    const first = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    await create(d);
    const sent = saves()[0][1];
    mockPost.mockClear();
    first.unmount();
    localStorage.clear();
    answer(() => Promise.resolve({ data: { id: "b1" } }));

    const page = renderWithProviders(<VendorBillsPage />);
    d = await open();
    await fill(d);
    await close(d);
    d = await open();
    expectKept(d);
    page.unmount(); // reload or browser back

    renderWithProviders(<VendorBillsPage />);
    d = await open();
    expectKept(d);
    await create(d);
    expect(saves()[0][1]).toEqual(sent);
  });

  it("a saved bill leaves nothing behind", async () => {
    renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    await create(d);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /New supplier/ })).toBeNull());
    d = await open();
    // the last supplier may come back from preferences; nothing typed does
    expect(numberBox(d)).toHaveValue("");
    expect(within(d).queryByRole("button", { name: "Start empty" })).toBeNull();
    const left = Object.entries({ ...localStorage }).filter(([k]) => k.includes("supplier-bill"));
    for (const [, v] of left) expect(v).not.toContain("INV-1");
  });

  it("Start empty clears it in one step", async () => {
    renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    await close(d);
    d = await open();
    fireEvent.click(within(d).getByRole("button", { name: "Start empty" }));
    expectBlank(d);
    await close(d);
    expectBlank(await open());
  });

  it("another person, another business and a signed-out reader never see it", async () => {
    let page = renderWithProviders(<VendorBillsPage />);
    await fill(await open());
    const visit = async (who: typeof mockUser) => {
      page.unmount();
      mockUser = who;
      page = renderWithProviders(<VendorBillsPage />);
      return open();
    };
    for (const who of [{ id: "u2", tenantSlug: "acme" }, { id: "u1", tenantSlug: "other" }, null])
      expectBlank(await visit(who));
    expectKept(await visit({ id: "u1", tenantSlug: "acme" }));
  });

  it("a support session neither sees the person's kept bill nor leaves its own", async () => {
    renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    await close(d);
    setImpersonation("x.e30.y", "acme");
    d = await open();
    expectBlank(d);
    set(numberBox(d), "SUPPORT");
    await close(d);
    clearImpersonation();
    expectKept(await open());
  });

  it("a blank form keeps nothing and never wipes another tab's bill", async () => {
    renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await close(d);
    expect(localStorage.length).toBe(0);
    d = await open(); // this tab's blank form
    const key = "routeflow:supplier-bill-draft:v1:acme:u1";
    localStorage.setItem(key, "other tab");
    await close(d);
    expect(localStorage.getItem(key)).toBe("other tab");
    expectBlank(await open()); // unreadable: a blank form, no crash
  });

  it("a bill opened from a purchase order neither reads nor writes the kept one", async () => {
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    page.unmount();
    const kept = JSON.stringify({ ...localStorage });
    mockQuery = "tab=inventory&fromPo=po1";
    renderWithProviders(<VendorBillsPage />);
    d = await dialogNow();
    expect(numberBox(d)).toHaveValue("");
    set(numberBox(d), "FROM-PO");
    expect(JSON.stringify({ ...localStorage })).toBe(kept);
  });

  it("a reload while saving sends the same key, so the bill is not recorded twice", async () => {
    answer(() => new Promise(() => {}));
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    await create(d);
    page.unmount();
    answer(() => Promise.resolve({ data: { id: "b1" } }));
    renderWithProviders(<VendorBillsPage />);
    d = await open();
    await create(d);
    const [a, b] = saves().map((c) => c[2]?.headers?.["Idempotency-Key"]);
    expect(a).toBeTruthy();
    expect(b).toBe(a);
  });
});

describe("After Create bill (W-3048)", () => {
  it("says stock goes up when received, with a link to the bill", async () => {
    renderWithProviders(<VendorBillsPage />);
    const d = await open();
    await fill(d);
    await create(d);
    expect(
      await screen.findByText("Bill saved. Stock goes up when you mark it received."),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "View bill" }));
    expect(mockPush).toHaveBeenCalledWith("/vendor-bills/b1");
  });

  it("a bill on a purchase order does not promise stock from this bill", async () => {
    renderWithProviders(<VendorBillsPage />);
    const d = await open();
    await fill(d);
    set(supplier(d), "s1");
    set(within(d).getByDisplayValue("No linked PO"), "po1");
    await create(d);
    expect(
      await screen.findByText("Bill saved. Its purchase order moves the stock, not this bill."),
    ).toBeInTheDocument();
  });
  it("a key once sent is not offered after 23 hours: the server has forgotten it", async () => {
    answer(() => Promise.reject(new Error("Network Error")));
    const page = renderWithProviders(<VendorBillsPage />);
    let d = await open();
    await fill(d);
    await create(d);
    page.unmount();
    const clock = jest.spyOn(Date, "now").mockReturnValue(Date.now() + 23.5 * 60 * 60 * 1000);
    renderWithProviders(<VendorBillsPage />);
    d = await open();
    expectBlank(d);
    clock.mockRestore();
  });
});

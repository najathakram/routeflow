import * as React from "react";
import { screen, within, fireEvent, waitFor, renderWithProviders } from "@/test-utils/render";
import VendorBillsPage from "./page";

/** W-3048: after Create bill, say what the save did to stock, and link to the bill. */

const mockPush = jest.fn();
let mockQuery = "tab=inventory";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams(mockQuery),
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

const answer = (bill: object) =>
  mockPost.mockImplementation((url: string) =>
    Promise.resolve({ data: url === "/vendor-bills" ? bill : { duplicate: null } }),
  );

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
});

async function create(build: (d: HTMLElement) => Promise<void> | void) {
  renderWithProviders(<VendorBillsPage />);
  fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
  const d = await screen.findByRole("dialog", { name: /New supplier bill/ });
  fireEvent.change(within(d).getAllByRole("combobox")[0], { target: { value: "s2" } });
  await build(d);
  fireEvent.click(within(d).getByRole("button", { name: "Create bill" }));
  await screen.findByText(/^Bill saved/);
}

const productLine = async (d: HTMLElement) => {
  fireEvent.focus(within(d).getByPlaceholderText(/Search product/));
  fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Bag/ }));
};
const typedLine = (d: HTMLElement) => {
  fireEvent.change(within(d).getByPlaceholderText(/Search product/), {
    target: { value: "Freight" },
  });
  fireEvent.change(within(d).getByPlaceholderText("0.00"), { target: { value: "40" } });
};

const STOCK = "Bill saved. Stock goes up when you mark it received.";

describe("After Create bill (W-3048)", () => {
  it("says stock is not in yet, with a way to the bill", async () => {
    answer({ id: "b1", status: "DRAFT" });
    await create(productLine);
    expect(screen.getByText(STOCK)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "View bill" }));
    expect(mockPush).toHaveBeenCalledWith("/vendor-bills/b1");
  });

  it("a bill the server answers as received promises nothing", async () => {
    answer({ id: "b1", status: "RECEIVED" });
    await create(productLine);
    expect(screen.getByText("Bill saved.")).toBeInTheDocument();
  });

  it("a bill voided before a replay answers promises nothing", async () => {
    answer({ id: "b1", status: "VOID", replayed: true });
    await create(productLine);
    expect(screen.getByText("Bill saved.")).toBeInTheDocument();
  });

  it("a bill with no product on any line moves no stock and says none", async () => {
    answer({ id: "b1", status: "DRAFT" });
    await create(typedLine);
    expect(screen.getByText("Bill saved.")).toBeInTheDocument();
  });

  it("a bill on a purchase order says the order moves the stock", async () => {
    answer({ id: "b1", status: "DRAFT" });
    await create(async (d) => {
      await productLine(d);
      fireEvent.change(within(d).getByDisplayValue("No linked PO"), { target: { value: "po1" } });
    });
    expect(
      screen.getByText("Bill saved. Its purchase order moves the stock, not this bill."),
    ).toBeInTheDocument();
  });
});

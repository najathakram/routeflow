import * as React from "react";
import userEvent from "@testing-library/user-event";
import { invoiceDraftKey } from "@/lib/invoice-draft-storage";
import { act, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
let mockTenantToday: string | undefined;
jest.mock("@/lib/tenant-timezone", () => ({
  ...jest.requireActual("@/lib/tenant-timezone"),
  useTenantToday: () => mockTenantToday,
}));

import NewInvoicePage from "./page";

/**
 * W-2719: "Total by product" under the lines, one row per family.
 * Harness copied from page.sale-date-chip.test.tsx.
 */

const mockPush = jest.fn();
window.HTMLElement.prototype.scrollIntoView = jest.fn();
let mockUser: Record<string, unknown> | null = null;
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: mockUser, isAuthenticated: !!mockUser, isLoading: false }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));

let mockCustomers: Array<Record<string, unknown>> = [];
const mockCreateSale = jest.fn();
const mockToast = jest.fn();
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: mockCustomers } }),
  useCustomerPrices: () => ({ data: [] }),
}));

let mockBarcodeProduct: Record<string, unknown> | undefined;
const mockApiPost = jest.fn();
const mockApiGet = jest.fn((url: string) => {
  if (url.startsWith("/products/barcode/")) {
    return mockBarcodeProduct
      ? Promise.resolve({ data: mockBarcodeProduct })
      : Promise.reject(new Error("not found"));
  }
  return Promise.resolve({ data: {} });
});
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));

const createInvoiceMutate = jest.fn();
const createInvoiceMutateAsync = jest.fn();
const updateInvoiceMutate = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({
    mutate: createInvoiceMutate,
    mutateAsync: createInvoiceMutateAsync,
    isPending: false,
  }),
  useUpdateInvoice: () => ({
    mutate: updateInvoiceMutate,
    mutateAsync: jest.fn(),
    isPending: false,
  }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));

jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: mockCreateSale, isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));

jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
}));

jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockApiGet(url),
    post: (...args: unknown[]) => mockApiPost(...args),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

let capturedOnScan: ((code: string) => void) | undefined;
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: (props: { onScan: (code: string) => void }) => {
    capturedOnScan = props.onScan;
    return null;
  },
}));
let mockCreated: ((p: Record<string, unknown>) => void) | undefined;
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: (props: { onCreated: (p: Record<string, unknown>) => void }) => {
    mockCreated = props.onCreated;
    return null;
  },
}));

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));

const flavor = (id: string, name: string) => ({
  id,
  name,
  variantName: name,
  parentProductId: "fam",
  parent: { name: "Acme Pod" },
  unit: "each",
  unitsPerBox: null,
  pricePerUnit: "2",
});
const CASED = { ...flavor("p4", "Grape"), unit: "case", unitsPerBox: 10 };
const loose = (id: string, name: string) => ({
  ...flavor(id, name),
  variantName: null,
  parentProductId: null,
  parent: null,
});
const FLAVORS = [
  flavor("p1", "Mango"),
  flavor("p2", "Mint"),
  flavor("p3", "Cola"),
  CASED,
  loose("n1", "ACME POD 30K 5-CT - MINT"),
  loose("n2", "ACME POD 30K 5-CT - MANGO"),
  loose("n3", "ACME BAR 15K 5CT - ICE"),
  { ...loose("n4", ""), name: undefined as unknown as string },
];
const block = () => screen.queryByRole("region", { name: "Total by product" });
const rows = () => within(block()!).getAllByRole("listitem");

beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  mockUser = null;
  mockCustomers = [];
  mockTenantToday = "2026-12-22";
  mockBarcodeProduct = undefined;
  mockApiGet.mockImplementation((url: string) => {
    const id = url.replace("/products/barcode/", "").replace("/products/", "");
    const p = FLAVORS.find((f) => f.id === id);
    if (p) return Promise.resolve({ data: p });
    if (url.startsWith("/products/barcode/")) return Promise.reject(new Error("not found"));
    return Promise.resolve({ data: {} });
  });
});

/** The top scan box, as a wedge scanner drives it: type, Enter. */
async function scan(user: ReturnType<typeof userEvent.setup>, code: string) {
  await user.type(screen.getByPlaceholderText(/^Scan barcode/), `${code}{Enter}`);
  const p = FLAVORS.find((f) => f.id === code)!;
  await screen.findAllByDisplayValue(p.parent ? `Acme Pod - ${p.name}` : p.name);
}

describe("W-2719: Total by product on New invoice", () => {
  const open = async () => {
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(await screen.findByRole("button", { name: /^new invoice/i }));
    await screen.findByText("Total quantity");
    return user;
  };

  it("three flavors scanned one by one are one row with the sum", async () => {
    const user = await open();
    expect(block()).toBeNull();
    await scan(user, "p1");
    await scan(user, "p1");
    await scan(user, "p2");
    await scan(user, "p3");
    await waitFor(() => expect(block()).toHaveTextContent("Acme Pod4 pcs"));
    expect(rows()).toHaveLength(1);
    expect(screen.getByText("Total quantity").parentElement).toHaveTextContent("4 pcs");
  });

  it("flavors with no parent are one row, by the name before the dash", async () => {
    const user = await open();
    for (const code of ["n1", "n2", "n2", "n3"]) await scan(user, code);
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(rows()[0]).toHaveTextContent("ACME POD 30K 5-CT3 pcs");
    expect(rows()[1]).toHaveTextContent("ACME BAR 15K 5CT - ICE1 pc");
  });

  it("a product made on the spot counts under its own name", async () => {
    const user = await open();
    await scan(user, "p1");
    await scan(user, "p2");
    await waitFor(() => expect(block()).toHaveTextContent("Acme Pod2 pcs"));
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    const inputs = screen.getAllByPlaceholderText("Description / product…");
    await user.type(inputs[inputs.length - 1]!, "Acme Tray");
    await user.click(await screen.findByRole("button", { name: /create/i }));
    act(() =>
      mockCreated!({
        id: "new-1",
        name: "Acme Tray",
        pricePerUnit: "3",
        parentProductId: null,
        unit: "each",
        unitsPerBox: null,
      }),
    );
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(rows()[1]).toHaveTextContent("Acme Tray1 pc");
  });

  it("a boxed flavor beside loose ones shows both under the total (N3)", async () => {
    const user = await open();
    await scan(user, "p4");
    await scan(user, "p4");
    await scan(user, "p1");
    await scan(user, "p1");
    await waitFor(() => expect(block()).toHaveTextContent("2 boxes · 2 pcs"));
  });

  /** A saved draft at 2.00, restored: two flavors of one parent, unless told otherwise. */
  const restore = async (
    lines: Array<[string, string, number]> = [
      ["p1", "Acme Pod - Mango", 12],
      ["p2", "Acme Pod - Mint", 8],
    ],
  ) => {
    mockUser = { id: "user-1", role: "SUPER_ADMIN", tenantSlug: "acme" };
    const line = (productId: string, description: string, qty: number) => ({
      productId,
      description,
      qty,
      unitPrice: 2,
      discount: 0,
      taxable: false,
    });
    window.localStorage.setItem(
      invoiceDraftKey("acme", "user-1")!,
      JSON.stringify({
        v: 1,
        savedAt: Date.now() - 60_000,
        total: 0,
        data: {
          basis: "newSale",
          customer: null,
          reference: "",
          subject: "",
          terms: "",
          issueDate: "2026-12-22",
          dueDate: "2027-01-21",
          dueDateEdited: false,
          termsText: "",
          notes: "",
          deliveredNow: true,
          deliveredOn: "2026-12-22",
          depositOpen: false,
          depositPercent: null,
          depositDueDate: "",
          adjustment: 0,
          lines: lines.map((l) => line(...l)),
        },
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(await screen.findByRole("button", { name: "Restore" }));
    await screen.findByDisplayValue(lines[0]![1]);
    return user;
  };
  const pickCustomer = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByPlaceholderText(/search customers/i));
    await user.click(await screen.findByText("Acme Co"));
  };

  it("a restored draft shows the same totals, and neither the draft nor the sale carries the product", async () => {
    mockCustomers = [{ id: "cust-1", businessName: "Acme Co" }];
    const user = await restore();
    await waitFor(() => expect(block()).toHaveTextContent("Acme Pod20 pcs"));
    expect(JSON.stringify(window.localStorage)).not.toContain("parentProductId");
    await pickCustomer(user);
    await user.click(screen.getByRole("button", { name: /issue invoice/i }));
    await waitFor(() => expect(mockCreateSale).toHaveBeenCalledTimes(1));
    const body = JSON.stringify(mockCreateSale.mock.calls[0][0]);
    expect(body).toContain('"productId":"p1"');
    expect(body).not.toContain("parentProductId");
    expect(body).not.toContain('"product":');
  });

  it("a restored draft of flavors with no parent shows the rows it had when they were scanned", async () => {
    await restore([
      ["n1", "ACME POD 30K 5-CT - MINT", 1],
      ["n2", "ACME POD 30K 5-CT - MANGO", 2],
      ["n3", "ACME BAR 15K 5CT - ICE", 1],
    ]);
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(rows()[0]).toHaveTextContent("ACME POD 30K 5-CT3 pcs");
    expect(rows()[1]).toHaveTextContent("ACME BAR 15K 5CT - ICE1 pc");
  });

  it("a restored product that comes back without its name never breaks the page", async () => {
    await restore([
      ["n1", "ACME POD 30K 5-CT - MINT", 1],
      ["n2", "ACME POD 30K 5-CT - MANGO", 2],
      ["n4", "Acme Tray", 1],
    ]);
    expect(screen.getByDisplayValue("Acme Tray")).toBeInTheDocument();
    expect(block()).toBeNull();
  });

  it("a restored line keeps its price when the customer changes (N2)", async () => {
    mockCustomers = [{ id: "cust-1", businessName: "Acme Co" }];
    const user = await restore();
    // the catalog moved after the restore: only a line picked on this form may follow it
    FLAVORS.forEach((f) => (f.pricePerUnit = "5"));
    await pickCustomer(user);
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryAllByDisplayValue("5.00")).toHaveLength(0);
    expect(screen.getAllByDisplayValue("2.00")).toHaveLength(2);
    FLAVORS.forEach((f) => (f.pricePerUnit = "2"));
  });
});

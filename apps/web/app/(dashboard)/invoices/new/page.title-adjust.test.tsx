import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import NewInvoicePage from "./page";

const mockSetTitle = jest.fn();
jest.mock("@/lib/page-title-context", () => ({
  usePageTitle: () => ({ title: "", setTitle: mockSetTitle }),
}));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [{ id: "cust-1", businessName: "Acme Co" }] } }),
  useCustomerPrices: () => ({ data: [] }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn((url: string) =>
      Promise.resolve({
        data: url.startsWith("/products/barcode/")
          ? { id: "prod-1", name: "Gum", pricePerUnit: "5" }
          : url === "/settings"
            ? { taxRate: 0 }
            : {},
      }),
    ),
    post: jest.fn().mockResolvedValue({ data: {} }),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
const mockRevert = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
  useRevertInvoiceToDraft: () => ({ mutateAsync: mockRevert }),
}));
const mockSaleMutate = jest.fn();
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: mockSaleMutate, isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
let capturedOnScan: ((code: string) => void) | undefined;
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: (props: { onScan: (code: string) => void }) => {
    capturedOnScan = props.onScan;
    return null;
  },
}));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));

async function openOtherCharge() {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(
    await screen.findByRole("button", { name: /^fee or correction \(no products\)$/i }),
  );
  return user;
}

describe("W-1870 r2: the title follows the basis, Adjustment shows its zero", () => {
  beforeEach(() => jest.clearAllMocks());

  it("the page title is New invoice on the chooser and a sale, Fee or correction on a fee", async () => {
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    expect(mockSetTitle).toHaveBeenLastCalledWith("New invoice");
    await user.click(await screen.findByRole("button", { name: /^new invoice/i }));
    expect(mockSetTitle).toHaveBeenLastCalledWith("New invoice");
  });

  it("the fee form sets the title Fee or correction", async () => {
    await openOtherCharge();
    expect(mockSetTitle).toHaveBeenLastCalledWith("Fee or correction");
  });

  it("Adjustment renders 0.00 with a $ prefix", async () => {
    await openOtherCharge();
    const row = screen.getByText("Adjustment").parentElement!;
    expect(within(row).getByDisplayValue("0.00")).toBeInTheDocument();
    expect(within(row).getByText("$")).toBeInTheDocument();
  });
});

describe("W-1870 r2 round 2: the dates grid and the Adjustment dollar sign", () => {
  beforeEach(() => jest.clearAllMocks());

  it("at 390 the dates are two columns and Due Date takes the whole second row, so its year shows", async () => {
    await openOtherCharge();
    const due = screen.getByText(/due date \*/i).parentElement!;
    const grid = due.parentElement!;
    expect(grid.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["grid-cols-2", "sm:grid-cols-3"]),
    );
    expect(grid.className.split(/\s+/)).not.toContain("grid-cols-3");
    expect(due.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["col-span-2", "sm:col-span-1"]),
    );
  });

  it("the $ sits in one group with the Adjustment input, not apart across the row", async () => {
    await openOtherCharge();
    const input = within(screen.getByText("Adjustment").parentElement!).getByDisplayValue("0.00");
    const group = input.parentElement!;
    expect(group.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["relative", "flex"]), // PR-10: the $ is drawn inside the field
    );
    expect(within(group).getByText("$")).toBeInTheDocument();
  });
});

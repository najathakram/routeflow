import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import EditInvoicePage from "./page";

/**
 * Invoice edit footer: subtotal / tax / total are summed from rounded line totals and the tax is
 * rounded ONCE, exactly as the server stores them. The footer used to sum raw floats, so a tax of
 * 0.7 x 5% = 0.034999999999999996 displayed as $0.03 while the saved invoice stores $0.04.
 */

let mockInvoice: Record<string, unknown> | undefined;
let mockCustomer: Record<string, unknown> | undefined;
const updateMutate = jest.fn();

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  useUpdateInvoice: () => ({ mutate: updateMutate, mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: undefined }),
  useCustomer: () => ({ data: mockCustomer, isLoading: false }),
  useCustomerPrices: () => ({ data: undefined, isLoading: false }),
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => ({ data: [] }),
  useProducts: () => ({ data: undefined }),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

const draft = (items: unknown[], extra: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-0001",
  customerId: "c1",
  status: "DRAFT",
  issueDate: "2026-09-20T00:00:00.000Z",
  discount: 0,
  shippingFee: 0,
  items,
  ...extra,
});

const row = (label: string): HTMLElement => {
  const el = screen.getAllByText(label).find((n) => n.tagName === "DT");
  if (!el) throw new Error(`no summary row "${label}"`);
  return el.parentElement as HTMLElement;
};

describe("invoice edit footer — rounded like the server", () => {
  it.each([
    ["a tax-exempt customer pays no tax", true, "$15.00"],
    ["any other customer pays it", false, "$16.20"],
  ])("a delivery fee saved with 8%% tax: %s", (_name, isTaxExempt, total) => {
    mockCustomer = { id: "c1", businessName: "Acme", isTaxExempt };
    mockInvoice = draft([
      { id: "li-0", description: "Delivery", qty: 1, unitPrice: 15, taxRate: 0.08, discount: 0 },
    ]);
    renderWithProviders(<EditInvoicePage />);
    mockCustomer = undefined;
    expect(row("Total")).toHaveTextContent(total);
  });

  it("rounds a half-cent tax up: $0.70 @ 5% shows Tax $0.04 and Total $0.74 (never $0.03)", () => {
    mockInvoice = draft([
      { id: "li-1", description: "Gum", qty: 1, unitPrice: 0.7, taxRate: 0.05, discount: 0 },
    ]);
    renderWithProviders(<EditInvoicePage />);
    expect(row("Tax")).toHaveTextContent("$0.04");
    expect(row("Total")).toHaveTextContent("$0.74");
  });

  it("a boxed line totals $12.90 in the footer, never $309.60", () => {
    mockInvoice = draft([
      {
        id: "li-2",
        description: "Case of widgets",
        qty: 24,
        boxes: 1,
        pieces: 0,
        unitsPerBox: 24,
        unitPrice: 12.9,
        taxRate: 0,
        discount: 0,
      },
    ]);
    renderWithProviders(<EditInvoicePage />);
    expect(row("Subtotal")).toHaveTextContent("$12.90");
    expect(row("Total")).toHaveTextContent("$12.90");
  });

  it("tax is rounded once over the invoice: two $1.10 lines @ 5% -> Tax $0.11, Total $2.31", () => {
    mockInvoice = draft([
      { id: "li-3", description: "A", qty: 1, unitPrice: 1.1, taxRate: 0.05, discount: 0 },
      { id: "li-4", description: "B", qty: 1, unitPrice: 1.1, taxRate: 0.05, discount: 0 },
    ]);
    renderWithProviders(<EditInvoicePage />);
    expect(row("Tax")).toHaveTextContent("$0.11");
    expect(row("Total")).toHaveTextContent("$2.31");
  });
});

describe("invoice edit footer: category tax (W-3746)", () => {
  const taxed = {
    id: "li-7",
    productId: "p-7",
    description: "Tea",
    qty: 10,
    unitPrice: 20,
    subtotal: 200,
    taxRate: 0,
    discount: 0,
    trackedCategoryId: "cat",
    categoryTaxType: "PERCENT_OF_SALE",
    categoryTaxRate: "0.1",
    categoryPriceIncludesTax: false,
    categoryTaxAmount: "20",
  };

  it("10 x $20.00 with 10%: $220.00, and $198.00 at $18.00", async () => {
    mockInvoice = draft([taxed]);
    const user = userEvent.setup();
    renderWithProviders(<EditInvoicePage />);
    expect(row("Tax")).toHaveTextContent("$20.00");
    expect(row("Total")).toHaveTextContent("$220.00");
    await user.click(screen.getByLabelText("Unit price"));
    await user.keyboard("18");
    await user.tab();
    expect(row("Total")).toHaveTextContent("$198.00");
  });

  it("a tax-exempt customer owes none of it", () => {
    mockCustomer = { id: "c1", businessName: "Acme", isTaxExempt: true };
    mockInvoice = draft([taxed]);
    renderWithProviders(<EditInvoicePage />);
    mockCustomer = undefined;
    expect(row("Total")).toHaveTextContent("$200.00");
  });
});

describe("invoice edit — a line discount above its line", () => {
  const overDiscounted = () =>
    draft([
      {
        id: "li-5",
        description: "Gum",
        qty: 1,
        unitPrice: 5,
        taxRate: 0,
        discount: 50,
        subtotal: -45,
      },
      { id: "li-6", description: "Mints", qty: 1, unitPrice: 100, taxRate: 0, discount: 0 },
    ]);

  it("the footer follows the server, which never floors a line: Subtotal and Total are $55.00, not $100.00", () => {
    mockInvoice = overDiscounted();
    renderWithProviders(<EditInvoicePage />);
    expect(row("Subtotal")).toHaveTextContent("$55.00");
    expect(row("Total")).toHaveTextContent("$55.00");
  });

  it("Save Changes refuses it with a fixed message and sends nothing", async () => {
    updateMutate.mockClear();
    mockInvoice = overDiscounted();
    renderWithProviders(<EditInvoicePage />);
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(screen.getByText("Line discount cannot exceed the line total.")).toBeInTheDocument();
    expect(updateMutate).not.toHaveBeenCalled();
  });
});

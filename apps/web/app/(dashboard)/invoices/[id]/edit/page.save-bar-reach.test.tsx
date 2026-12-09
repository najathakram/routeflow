import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import EditInvoicePage from "./page";

const updateMutate = jest.fn();
let mockInvoice: Record<string, unknown> | undefined;
let mockPending = false;

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  useUpdateInvoice: () => ({
    mutate: updateMutate,
    mutateAsync: jest.fn(),
    isPending: mockPending,
  }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: undefined }),
  useCustomer: () => ({ data: undefined, isLoading: false }),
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
// A stand-in that lets a test report an invalid custom term, as the real select does on a bad day count.
jest.mock("@/components/PaymentTermsSelect", () => ({
  PaymentTermsSelect: ({ onInvalidChange }: { onInvalidChange?: (v: boolean) => void }) => (
    <button type="button" onClick={() => onInvalidChange?.(true)}>
      make terms invalid
    </button>
  ),
}));

const draft = () => ({
  id: "inv-1",
  invoiceNumber: "INV-0001",
  customerId: "c1",
  status: "DRAFT",
  issueDate: "2026-09-20T00:00:00.000Z",
  dueDate: "2026-10-20T00:00:00.000Z",
  discount: 0,
  shippingFee: 0,
  items: [
    {
      id: "li-1",
      productId: "p1",
      description: "Item",
      qty: 4,
      boxes: null,
      pieces: null,
      unitsPerBox: null,
      unitPrice: 24,
      discount: 0,
      taxRate: 0,
      subtotal: 96,
    },
  ],
});

beforeEach(() => {
  jest.clearAllMocks();
  mockPending = false;
  mockInvoice = draft();
});

describe("W-1870 r2 edit: page split and line grid", () => {
  it("the right column only sits beside the lines from xl (3/4 and 1/4), so the description keeps room", () => {
    renderWithProviders(<EditInvoicePage />);
    const grid = screen.getByText("Invoice summary").closest(".grid")!;
    expect(grid.className.split(/\s+/)).toContain("xl:grid-cols-4");
    expect(grid.className.split(/\s+/)).not.toContain("lg:grid-cols-3");
    expect(screen.getByText("Invoice dates").closest('[class~="xl:col-span-3"]')).not.toBeNull();
    expect(screen.getByText("Invoice summary").closest('[class~="xl:col-span-1"]')).not.toBeNull();
  });

  it("pins the line template (md up, so a landscape phone keeps the stacked card): description minmax(140px,1fr), Unit price 140px, Amount 80px", () => {
    renderWithProviders(<EditInvoicePage />);
    const row = screen.getByRole("button", { name: "Remove line" }).closest(".grid")!;
    expect(row.className.split(/\s+/)).toContain(
      "md:grid-cols-[minmax(140px,1fr)_68px_140px_70px_60px_80px_28px]",
    );
  });
});

describe("W-1870 r2 edit: bar clears the scroller", () => {
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
  afterEach(() => {
    if (original) Object.defineProperty(HTMLElement.prototype, "offsetHeight", original);
    document.getElementById("main-content")?.remove();
  });

  it("sets scroll-padding-bottom to bar height + 16 while mounted and lets go on unmount", () => {
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get: () => 80,
    });
    const main = document.createElement("div");
    main.id = "main-content";
    document.body.appendChild(main);
    const { unmount } = renderWithProviders(<EditInvoicePage />);
    expect(main.style.getPropertyValue("scroll-padding-bottom")).toBe("96px");
    unmount();
    expect(main.style.getPropertyValue("scroll-padding-bottom")).toBe("");
  });
});

describe("W-1870 r2 edit: bar guards", () => {
  it("invalid payment terms disable Save and say why in the bar", async () => {
    renderWithProviders(<EditInvoicePage />);
    await userEvent.setup().click(screen.getByRole("button", { name: "make terms invalid" }));
    const bar = screen.getByTestId("edit-save-bar");
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    expect(bar).toHaveTextContent("Fix the payment terms to save.");
  });

  it("no reason shows while the terms are fine", () => {
    renderWithProviders(<EditInvoicePage />);
    expect(screen.queryByText("Fix the payment terms to save.")).not.toBeInTheDocument();
  });

  it("Cancel is disabled while a save is in flight", () => {
    mockPending = true;
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByRole("link", { name: "Cancel" })).toHaveAttribute("aria-disabled", "true");
  });

  it("Cancel is live otherwise", () => {
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByRole("link", { name: "Cancel" })).toHaveAttribute("aria-disabled", "false");
  });

  it("Tax % trims trailing zeros on the page (0 and 8.25, not 0.0000 and 8.2500)", () => {
    mockInvoice = draft();
    (mockInvoice.items as Array<Record<string, unknown>>).push({
      ...(mockInvoice.items as Array<Record<string, unknown>>)[0],
      id: "li-2",
      taxRate: 0.0825,
    });
    renderWithProviders(<EditInvoicePage />);
    const taxes = screen.getAllByLabelText("Tax %");
    expect(taxes[0]).toHaveValue("0");
    expect(taxes[1]).toHaveValue("8.25");
  });
});
